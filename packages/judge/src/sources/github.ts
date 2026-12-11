import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { CodeSourceRole, CodeTarget } from "@lorelum/judge-protocol";
import {
  component,
  errorCode,
  githubClient,
  type Json,
  object,
  sha,
  string,
} from "./github-client.js";
import { collectGithubComparison } from "./github-comparison.js";
import { githubPinnedReads, type View } from "./github-reads.js";
import { SourceCollector } from "./shared.js";
import type { SourceOptions, SourceSession } from "./types.js";

type Route = { repo: string; kind: string; tail: string; fragment: string };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function routeOf(raw: string): Route {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port ||
    url.username ||
    url.password ||
    url.search
  )
    throw new Error("unsupported_github_url");
  const parts = url.pathname.replace(/\/$/, "").split("/").slice(1).map(decodeURIComponent);
  const owner = parts.shift();
  const name = parts.shift()?.replace(/\.git$/, "");
  if (
    !owner ||
    !name ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    !/^[\w.-]+$/.test(owner) ||
    !/^[\w.-]+$/.test(name) ||
    parts.some((p) => !p || p === "." || p === ".." || p.includes("\\"))
  )
    throw new Error("invalid_github_path");
  const kind = parts.shift() ?? "repository";
  if (!["repository", "tree", "blob", "commit", "compare", "pull", "issues"].includes(kind))
    throw new Error("unsupported_github_route");
  if (kind === "repository" && parts.length) throw new Error("unsupported_github_route");
  return { repo: `${owner}/${name}`, kind, tail: parts.join("/"), fragment: url.hash.slice(1) };
}

/** Reads only GitHub REST GET resources; all code is subsequently read by immutable object ID. */
export async function collectGithubSource(
  target: Extract<CodeTarget, { kind: "github" }>,
  options: SourceOptions,
  supplementaryReads = 0,
): Promise<SourceSession> {
  const collector = new SourceCollector(options);
  const { snapshot, limits } = collector;
  const changedPaths = new Set<string>();
  let root: Route | undefined;
  let verifyState: (() => Promise<boolean>) | undefined;
  const requirementVerifiers: { source: string; verify: () => Promise<boolean> }[] = [];
  const issue = (code: string, source?: string, fatal = false, detail?: string) => {
    collector.issue(code, `GitHub source: ${code}${detail ? ` (${detail})` : ""}`, source, fatal);
  };
  const omitted = (path: string, code: string) => {
    collector.omit(path, code, `GitHub source: ${code}`);
  };
  const client = githubClient(collector, options);
  const { active, authorize, api, commit, pages } = client;
  const { policy, views, tree, view, readFile, collectTree, read } = githubPinnedReads(
    collector,
    client,
    changedPaths,
    supplementaryReads,
    issue,
    omitted,
  );
  const comparisonReader = {
    source: target.url,
    snapshot,
    api,
    view,
    readFile,
    issue,
    omitted,
    changedPaths,
    maxBytes: limits.maxBytes,
    supplementaryReads,
  };

  const material = (row: Json, path: string, role: CodeSourceRole) => {
    const body = typeof row.body === "string" ? row.body : "";
    const title = typeof row.title === "string" ? `${row.title}\n\n` : "";
    // Include the inline comment's recorded location, not a fabricated location in the fixed code snapshot.
    const location =
      typeof row.path === "string"
        ? `Path: ${row.path}\nCommit: ${typeof row.commit_id === "string" ? row.commit_id : "unknown"}\nLine: ${typeof row.line === "number" ? row.line : "outdated"}\nSide: ${typeof row.side === "string" ? row.side : "unknown"}\n\n`
        : "";
    const text = title + location + body;
    if (!collector.discover(path)) return false;
    const protectedReference =
      role === "requirement" || (root?.fragment && path.endsWith(`#${root.fragment}`));
    const bytes = Buffer.from(text);
    if (
      !protectedReference &&
      policy.reservedSlots &&
      (!collector.canEmitItem(path, bytes.byteLength, policy.reservedSlots, policy.reservedBytes) ||
        !collector.canAcquireBytes(bytes.byteLength, path, false, policy.reservedBytes))
    )
      return true;
    if (collector.reserveBytes(bytes.byteLength, path))
      collector.add({
        path,
        bytes,
        role,
        side: "current",
        version: `github-content:${digest(JSON.stringify(row))}`,
        provenance: "github",
      });
    return true;
  };
  const issueSource = async (repo: string, number: string, fragment = "") => {
    const row = object(await api(repo, `issues/${number}`));
    material(row, `https://github.com/${repo}/issues/${number}`, "requirement");
    if (fragment.startsWith("issuecomment-")) {
      const id = fragment.slice(13);
      if (!/^\d+$/.test(id)) throw new Error("invalid_comment_id");
      const comment = object(await api(repo, `issues/comments/${id}`));
      if (string(comment.issue_url) !== `https://api.github.com/repos/${repo}/issues/${number}`)
        throw new Error("comment_target_mismatch");
      material(comment, `https://github.com/${repo}/issues/${number}#${fragment}`, "opinion");
    } else
      await pages(repo, `issues/${number}/comments`, (comment) =>
        material(
          comment,
          `https://github.com/${repo}/issues/${number}#issuecomment-${stringId(comment.id)}`,
          "opinion",
        ),
      );
    const identity = digest(JSON.stringify(row));
    return async () => digest(JSON.stringify(await api(repo, `issues/${number}`))) === identity;
  };

  const resolvePath = async (repo: string, tail: string, kind: string) => {
    const parts = tail.split("/");
    const matches: { ref: string; version: string; path: string; selected: View }[] = [];
    for (let index = 1; index <= parts.length; index++) {
      active();
      const ref = parts.slice(0, index).join("/");
      const path = parts.slice(index).join("/");
      if (kind === "blob" && !path) continue;
      let version: string;
      try {
        version = await commit(repo, ref);
      } catch (error) {
        if (["http_404", "http_422"].includes(errorCode(error))) continue;
        throw error;
      }
      const candidate: View = {
        repo,
        sha: version,
        side: "current",
        tree: await tree(repo, version),
      };
      const entry = candidate.tree.entries.get(path);
      if (
        (!path && kind === "tree") ||
        (entry && (kind === "blob" ? entry.type === "blob" : entry.type === "tree"))
      )
        matches.push({ ref, version, path, selected: candidate });
      else if (!candidate.tree.complete) throw new Error("ambiguous_ref_incomplete_tree");
    }
    if (matches.length !== 1)
      throw new Error(matches.length ? "ambiguous_ref" : "ref_or_path_not_found");
    const match = matches[0];
    if (!match) throw new Error("ref_or_path_not_found");
    views.push(match.selected);
    verifyState = async () => (await commit(repo, match.ref)) === match.version;
    await collectTree(match.selected, match.path);
  };
  const verify = async () => {
    if (!collector.beginVerification()) return;
    try {
      active();
      if (verifyState && !(await verifyState())) {
        snapshot.consistent = false;
        issue("source_changed", target.url);
      }
      for (const reference of requirementVerifiers) {
        if (!(await reference.verify())) {
          snapshot.consistent = false;
          issue("source_changed", reference.source);
        }
      }
    } catch (error) {
      const code = errorCode(error);
      issue(
        code === "cancelled" ? "cancelled" : "verification_unavailable",
        target.url,
        false,
        code,
      );
    }
  };
  try {
    active();
    root = routeOf(target.url);
    policy.kind = root.kind;
    authorize(root.repo);
    const { repo, kind, tail, fragment } = root;
    if (kind === "repository") {
      const metadata = object(await api(repo, ""));
      const branch = string(metadata.default_branch);
      const version = await commit(repo, branch);
      verifyState = async () => (await commit(repo, branch)) === version;
      await collectTree(await view(repo, version, "current"));
    } else if (kind === "tree" || kind === "blob") await resolvePath(repo, tail, kind);
    else if (kind === "commit") {
      if (!tail || tail.includes("/")) throw new Error("invalid_commit_route");
      const row = object(await api(repo, `commits/${component(tail)}`));
      const version = sha(row.sha);
      if (!Array.isArray(row.parents)) throw new Error("invalid_commit_parents");
      verifyState = async () => (await commit(repo, tail)) === version;
      if (row.parents.length)
        await collectGithubComparison(
          comparisonReader,
          repo,
          sha(object(row.parents[0]).sha),
          repo,
          version,
          "commit:first-parent",
          false,
        );
      else {
        snapshot.comparisons.push({
          source: target.url,
          kind: "commit:root",
          base: "empty-tree",
          head: version,
        });
        const current = await view(repo, version, "new");
        const recorded = snapshot.comparisons.at(-1);
        if (recorded && current.tree.complete)
          recorded.addedPaths = [...current.tree.entries.values()]
            .filter((entry) => entry.type !== "tree")
            .map((entry) => entry.path);
        await collectTree(current);
      }
    } else if (kind === "compare") {
      const separator = tail.includes("...") ? "..." : "..";
      const refs = tail.split(separator);
      if (refs.length !== 2 || !refs[0] || !refs[1]) throw new Error("invalid_compare_route");
      const resolveRef = async (value: string) => {
        const parts = value.split(":");
        const selectedRepo =
          parts.length === 1
            ? repo
            : `${parts[0]}/${parts.length === 3 ? parts[1] : repo.split("/")[1]}`;
        const ref = parts[parts.length - 1];
        if (parts.length > 3 || !ref) throw new Error("invalid_compare_ref");
        authorize(selectedRepo);
        return { repo: selectedRepo, ref, sha: await commit(selectedRepo, ref) };
      };
      const base = await resolveRef(refs[0]);
      const head = await resolveRef(refs[1]);
      verifyState = async () =>
        (await commit(base.repo, base.ref)) === base.sha &&
        (await commit(head.repo, head.ref)) === head.sha;
      await collectGithubComparison(
        comparisonReader,
        base.repo,
        base.sha,
        head.repo,
        head.sha,
        separator === "..." ? "compare:merge-base" : "compare:direct",
        separator === "...",
      );
    } else if (kind === "issues") {
      if (!/^\d+$/.test(tail)) throw new Error("invalid_issue_route");
      verifyState = await issueSource(repo, tail, fragment);
    } else if (kind === "pull") {
      const match = /^(\d+)(?:\/(files|commits))?$/.exec(tail);
      if (!match) throw new Error("invalid_pull_route");
      const number = match[1];
      const row = object(await api(repo, `pulls/${number}`));
      const base = object(row.base);
      const head = object(row.head);
      const baseSha = sha(base.sha);
      const headSha = sha(head.sha);
      const headRepo = string(object(head.repo).full_name);
      authorize(headRepo);
      verifyState = async () => {
        const next = object(await api(repo, `pulls/${number}`));
        const nextHead = object(next.head);
        return (
          sha(object(next.base).sha) === baseSha &&
          sha(nextHead.sha) === headSha &&
          string(object(nextHead.repo).full_name).toLowerCase() === headRepo.toLowerCase()
        );
      };
      // Keep room for a caller selected during preparation, but never displace
      // the PR description and its only target in a very small budget.
      policy.reservedSlots = Math.max(
        0,
        Math.min(supplementaryReads, Math.ceil(limits.maxFiles / 8), limits.maxFiles - 2),
      );
      policy.reservedBytes = policy.reservedSlots
        ? Math.min(Math.ceil(limits.maxBytes / 8), policy.reservedSlots * limits.maxFileBytes)
        : 0;
      material(row, `https://github.com/${repo}/pull/${number}`, "context");
      await collectGithubComparison(
        comparisonReader,
        repo,
        baseSha,
        headRepo,
        headSha,
        "pull:merge-base",
        true,
      );
      await pages(repo, `issues/${number}/comments`, (comment) =>
        material(
          comment,
          `https://github.com/${repo}/pull/${number}#issuecomment-${stringId(comment.id)}`,
          "opinion",
        ),
      );
      await pages(repo, `pulls/${number}/reviews`, (review) =>
        material(
          review,
          `https://github.com/${repo}/pull/${number}#pullrequestreview-${stringId(review.id)}`,
          "opinion",
        ),
      );
      await pages(repo, `pulls/${number}/comments`, (comment) =>
        material(
          comment,
          `https://github.com/${repo}/pull/${number}#discussion_r${stringId(comment.id)}`,
          "opinion",
        ),
      );
      if (fragment && !snapshot.discovered.some((p) => p.endsWith(`#${fragment}`)))
        issue("linked_comment_unavailable", target.url);
      // Explicit closing references are requirements; arbitrary discussion links do not grant repository access.
      const body = typeof row.body === "string" ? row.body : "";
      const refs = new Set<string>();
      for (const linked of body.matchAll(
        /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)?#?(\d+)\b/gi,
      )) {
        const linkedRepo = linked[1] ?? repo;
        const linkedNumber = linked[2];
        if (!linkedNumber) continue;
        if (
          linkedRepo.toLowerCase() !== repo.toLowerCase() &&
          !options.github?.repositories?.some((r) => r.toLowerCase() === linkedRepo.toLowerCase())
        ) {
          issue("linked_repository_not_authorized", `${linkedRepo}/issues/${linkedNumber}`);
          continue;
        }
        const key = `${linkedRepo}/${linkedNumber}`;
        if (!refs.has(key)) {
          refs.add(key);
          const verify = await issueSource(linkedRepo, linkedNumber);
          requirementVerifiers.push({
            source: `https://github.com/${linkedRepo}/issues/${linkedNumber}`,
            verify,
          });
        }
      }
    }
  } catch (error) {
    issue(
      errorCode(error),
      "github",
      !snapshot.items.some((item) => item.role === "target" || item.role === "requirement"),
    );
  }
  return { snapshot, readSides: [...new Set(views.map(({ side }) => side))], read, verify };
}
function stringId(value: unknown): string {
  if (typeof value !== "number" && typeof value !== "string") throw new Error("invalid_comment_id");
  const id = String(value);
  if (!/^\d+$/.test(id)) throw new Error("invalid_comment_id");
  return id;
}
