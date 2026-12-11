import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { CodeSide, CodeSourceRole } from "@lorelum/judge-protocol";
import { errorCode, type GithubClient, object, sha, string } from "./github-client.js";
import { githubComparisonPriority } from "./github-order.js";
import { type SourceCollector, validRequest } from "./shared.js";
import type { SourceReadRequest } from "./types.js";

type Entry = { path: string; sha: string; type: string; mode: string; size?: number };
type Tree = { entries: Map<string, Entry>; complete: boolean };
export type View = { repo: string; sha: string; side: CodeSide; tree: Tree };

export function githubPinnedReads(
  collector: SourceCollector,
  { active, api }: GithubClient,
  changedPaths: ReadonlySet<string>,
  supplementaryReads: number,
  issue: (code: string, source?: string, fatal?: boolean, detail?: string) => void,
  omitted: (path: string, code: string) => void,
) {
  const { snapshot } = collector;
  const views: View[] = [];
  const trees = new Map<string, Promise<Tree>>();
  const blobs = new Map<string, Uint8Array>();
  const policy: { kind?: string; reservedSlots: number; reservedBytes: number } = {
    reservedSlots: 0,
    reservedBytes: 0,
  };
  const tree = (repo: string, version: string): Promise<Tree> => {
    const key = `${repo}:${version}`;
    const cached = trees.get(key);
    if (cached) return cached;
    const load = async (): Promise<Tree> => {
      const result: Tree = { entries: new Map(), complete: true };
      let enumerating = true;
      const add = (raw: unknown, prefix = "") => {
        const row = object(raw);
        const path = prefix + string(row.path);
        if (
          !path ||
          path.startsWith("/") ||
          path.split("/").some((p) => p === ".." || p === "." || !p) ||
          path.includes("\\")
        )
          throw new Error("invalid_tree_path");
        if (!collector.discover(path)) {
          result.complete = false;
          enumerating = false;
          return;
        }
        const entry: Entry = {
          path,
          sha: sha(row.sha),
          type: string(row.type),
          mode: string(row.mode),
          ...(typeof row.size === "number" ? { size: row.size } : {}),
        };
        result.entries.set(path, entry);
      };
      const recursive = object(await api(repo, `git/trees/${version}?recursive=1`));
      if (!Array.isArray(recursive.tree)) throw new Error("invalid_tree");
      if (recursive.truncated !== true) {
        for (const row of recursive.tree) {
          if (!enumerating) break;
          add(row);
        }
      } else {
        // Recursive trees are capped by GitHub. Walk each directory instead; never treat the prefix as complete.
        const queue = [{ id: version, prefix: "" }];
        for (let cursor = 0; cursor < queue.length; cursor++) {
          if (!enumerating) break;
          const next = queue[cursor];
          if (!next) break;
          const response = object(await api(repo, `git/trees/${next.id}`));
          if (!Array.isArray(response.tree)) throw new Error("invalid_tree");
          if (response.truncated === true) result.complete = false;
          for (const raw of response.tree) {
            if (!enumerating) break;
            add(raw, next.prefix);
            const row = object(raw);
            if (row.type === "tree")
              queue.push({ id: sha(row.sha), prefix: `${next.prefix}${string(row.path)}/` });
          }
        }
      }
      if (!result.complete) omitted(`${repo}@${version}:tree`, "tree_incomplete");
      return result;
    };
    const pending = load();
    trees.set(key, pending);
    return pending;
  };
  const view = async (repo: string, version: string, side: CodeSide) => {
    const value: View = { repo, sha: version, side, tree: await tree(repo, version) };
    views.push(value);
    return value;
  };
  const readFile = async (
    selected: View,
    path: string,
    role: CodeSourceRole,
    request?: SourceReadRequest,
  ) => {
    const entry = selected.tree.entries.get(path);
    if (!entry || entry.type === "tree") throw new Error("file_not_found");
    if (!collector.discover(path)) return;
    if (entry.type !== "blob" || entry.mode === "160000") {
      omitted(path, "submodule_unavailable");
      return;
    }
    if (entry.mode === "120000") {
      omitted(path, "symlink_not_followed");
      return;
    }
    // Don't spend API or raw-byte budget fetching a blob we already know won't fit.
    if (!request && !collector.canEmitItem(path, 0, policy.reservedSlots)) return;
    const byteReserve =
      !request && policy.reservedBytes && snapshot.items.some((item) => item.role === "target")
        ? policy.reservedBytes
        : 0;
    // Both views are authorized separately; only verified Git object bytes are shared.
    let data = blobs.get(entry.sha);
    if (data === undefined) {
      if (
        entry.size !== undefined &&
        !collector.canAcquireBytes(entry.size, path, false, byteReserve)
      )
        return;
      const blob = object(await api(selected.repo, `git/blobs/${entry.sha}`));
      if (
        sha(blob.sha) !== entry.sha ||
        blob.encoding !== "base64" ||
        typeof blob.size !== "number"
      )
        throw new Error("invalid_blob");
      if (!collector.canAcquireBytes(blob.size, path, false, byteReserve)) return;
      const bytes = Buffer.from(string(blob.content).replace(/\s/g, ""), "base64");
      if (!collector.reserveBytes(bytes.byteLength, path)) return;
      if (bytes.byteLength !== blob.size) throw new Error("invalid_blob_size");
      const hashAlgorithm = entry.sha.length === 64 ? "sha256" : "sha1";
      if (
        createHash(hashAlgorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !==
        entry.sha
      )
        throw new Error("blob_identity_mismatch");
      data = bytes;
      blobs.set(entry.sha, data);
    }
    if (
      byteReserve &&
      !collector.canEmitItem(path, data.byteLength, policy.reservedSlots, byteReserve)
    )
      return;
    collector.add({
      path,
      bytes: data,
      role,
      side: selected.side,
      version: selected.sha,
      provenance: "github",
      ...(request ? { request } : {}),
      ...(supplementaryReads && policy.kind === "pull" && request?.kind === "search"
        ? { searchContextLines: 12 }
        : {}),
    });
  };
  const collectTree = async (selected: View, prefix = "", role: CodeSourceRole = "target") => {
    const rows = [...selected.tree.entries.values()]
      .filter(
        (e) =>
          e.type !== "tree" && (!prefix || e.path === prefix || e.path.startsWith(`${prefix}/`)),
      )
      .sort((a, b) => a.path.localeCompare(b.path));
    if (prefix && !rows.length && !selected.tree.entries.has(prefix))
      throw new Error("path_not_found");
    for (const entry of rows) {
      if (!collector.discover(entry.path)) break;
      try {
        await readFile(selected, entry.path, role);
      } catch (error) {
        omitted(entry.path, errorCode(error));
      }
    }
  };
  const read = async (request: SourceReadRequest): Promise<void> => {
    if (!validRequest(collector, request)) return;
    try {
      active();
      if (!policy.kind) throw new Error("source_unavailable");
      const path = request.path.replace(/\/$/, "");
      if (
        path.startsWith("/") ||
        path.includes("\\") ||
        path.split("/").some((p) => p === ".." || p === ".") ||
        path.includes("://")
      )
        throw new Error("path_not_authorized");
      // "current" is relative to this pinned source, never the repository's moving default branch.
      const defaultSide = views.some((v) => v.side === "new") ? "new" : "current";
      const side = !request.side || request.side === "current" ? defaultSide : request.side;
      const selected = views.find((v) => v.side === side);
      if (!selected) throw new Error("side_unavailable");
      if (request.kind === "read")
        await readFile(selected, path, changedPaths.has(path) ? "target" : "context", request);
      else if (request.kind === "list") {
        for (const entry of selected.tree.entries.values()) {
          if (!path || entry.path === path || entry.path.startsWith(`${path}/`)) {
            if (!collector.discover(entry.path)) break;
          }
        }
        if (!selected.tree.complete) issue("list_incomplete", path);
      } else if (request.kind === "search") {
        // Search is literal and local to the pinned tree; no code-search index can silently use another revision.
        const inScope = (entry: Entry) =>
          entry.type === "blob" &&
          (!path || entry.path === path || entry.path.startsWith(`${path}/`));
        const preparingPull = policy.kind === "pull" && supplementaryReads > 0;
        const initialCount = snapshot.items.length;
        // A single broad selector must not spend the entire request/slot
        // allowance needed for the rest of the trace and source verification.
        const entries = preparingPull
          ? [...selected.tree.entries.values()]
              .filter(inScope)
              .sort((a, b) => githubComparisonPriority(a.path) - githubComparisonPriority(b.path))
          : selected.tree.entries.values();
        let inspected = 0;
        for (const entry of entries) {
          if (!inScope(entry)) continue;
          if (preparingPull && (inspected >= 24 || snapshot.items.length - initialCount >= 4)) {
            issue("search_incomplete", path, false, "PR search window exhausted");
            break;
          }
          inspected++;
          await readFile(
            selected,
            entry.path,
            changedPaths.has(entry.path) ? "target" : "context",
            request,
          );
        }
        if (!selected.tree.complete) issue("search_incomplete", path);
      } else throw new Error("unsupported_read_kind");
    } catch (error) {
      issue(errorCode(error), request.path);
    }
  };
  return { tree, views, view, readFile, collectTree, read, policy };
}
