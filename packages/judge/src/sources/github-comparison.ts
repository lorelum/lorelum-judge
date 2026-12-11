import type { CodeSourceRole, SourceSnapshot } from "@lorelum/judge-protocol";
import { component, errorCode, type GithubClient, object, sha } from "./github-client.js";
import { githubComparisonPriority } from "./github-order.js";
import type { View } from "./github-reads.js";
import { migrationJournals } from "./pull-context.js";

interface ComparisonReader {
  source: string;
  snapshot: SourceSnapshot;
  api: GithubClient["api"];
  view: (repo: string, version: string, side: View["side"]) => Promise<View>;
  readFile: (view: View, path: string, role: CodeSourceRole) => Promise<void>;
  issue: (code: string, source?: string) => void;
  omitted: (path: string, code: string) => void;
  changedPaths: Set<string>;
  supplementaryReads: number;
  maxBytes: number;
}

export async function collectGithubComparison(
  {
    source,
    snapshot,
    api,
    view,
    readFile,
    issue,
    omitted,
    changedPaths,
    supplementaryReads,
    maxBytes,
  }: ComparisonReader,
  baseRepo: string,
  baseSha: string,
  headRepo: string,
  headSha: string,
  kind: string,
  useMergeBase: boolean,
) {
  const pull = kind === "pull:merge-base";
  let oldSha = baseSha;
  if (useMergeBase) {
    const headRef =
      baseRepo.toLowerCase() === headRepo.toLowerCase()
        ? headSha
        : `${headRepo.split("/")[0]}:${headSha}`;
    const compared = object(
      await api(baseRepo, `compare/${component(baseSha)}...${component(headRef)}`),
    );
    oldSha = sha(object(compared.merge_base_commit).sha);
  }
  snapshot.comparisons.push({
    source,
    kind,
    base: baseSha,
    head: headSha,
    ...(useMergeBase ? { mergeBase: oldSha } : {}),
  });
  const old = await view(baseRepo, oldSha, "old");
  const current = await view(headRepo, headSha, "new");
  const recorded = snapshot.comparisons.at(-1);
  const file = (entry: { type: string } | undefined) =>
    entry !== undefined && entry.type !== "tree";
  if (recorded && old.tree.complete && current.tree.complete) {
    recorded.addedPaths = [...current.tree.entries.values()]
      .filter((entry) => file(entry) && !file(old.tree.entries.get(entry.path)))
      .map((entry) => entry.path);
    recorded.deletedPaths = [...old.tree.entries.values()]
      .filter((entry) => file(entry) && !file(current.tree.entries.get(entry.path)))
      .map((entry) => entry.path);
  }
  let candidates: { path: string; view: View; priority: number; sideOrder: number }[] = [];
  for (const path of new Set([...old.tree.entries.keys(), ...current.tree.entries.keys()])) {
    const before = old.tree.entries.get(path);
    const after = current.tree.entries.get(path);
    if (before?.type === "tree" && after?.type === "tree") continue;
    if (before?.sha === after?.sha && before?.mode === after?.mode) continue;
    const hasNew = file(after);
    const hasOld = file(before);
    if (!hasNew && !hasOld) continue;
    changedPaths.add(path);
    const priority = githubComparisonPriority(path);
    if (hasNew) candidates.push({ path, view: current, priority, sideOrder: 0 });
    if (hasOld) candidates.push({ path, view: old, priority, sideOrder: hasNew ? 2 : 1 });
  }
  if (recorded && pull && old.tree.complete && current.tree.complete)
    recorded.changedPathCount = changedPaths.size;
  // Within a tier: changed head files, deleted files, then the baseline
  // copies of modified files. All stay discoverable for an exact read.
  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.sideOrder - b.sideOrder ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  // An unchanged registration file is not among the changed blobs. Read a
  // bounded number from the pinned trees before ordinary changes exhaust the
  // source budget; leave the supplementary reserve for the planner's callers.
  const companionByteLimit = Math.min(16_384, Math.floor(maxBytes / 16));
  const journals =
    pull && supplementaryReads
      ? migrationJournals(changedPaths, snapshot.discovered)
          .filter((path) =>
            [current, old].every((view) => {
              const entry = view.tree.entries.get(path);
              return !entry || (entry.size !== undefined && entry.size <= companionByteLimit);
            }),
          )
          .slice(0, 4)
      : [];
  const first = candidates[0];
  if (first && journals.length) {
    const companions = journals.flatMap((path) =>
      [current, old]
        .filter(
          (view) =>
            view.tree.entries.get(path)?.type === "blob" &&
            !(first.path === path && first.view === view),
        )
        .map((view) => ({ path, view, priority: 0, sideOrder: 0 })),
    );
    candidates = [
      first,
      ...companions,
      ...candidates.filter((c) => c !== first && !journals.includes(c.path)),
    ];
  }
  for (const { view: selected, path } of candidates) {
    const role = changedPaths.has(path) ? "target" : "context";
    try {
      await readFile(selected, path, role);
    } catch (error) {
      omitted(path, errorCode(error));
    }
  }
  if (!old.tree.complete || !current.tree.complete) issue("comparison_incomplete", source);
}
