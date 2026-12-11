import type { CodeSourceItem, SourceSnapshot } from "@lorelum/judge-protocol";
import { githubComparisonPriority } from "../sources/github-order.js";
import { migrationJournals } from "../sources/pull-context.js";

export function githubEvidenceOrder(
  items: readonly CodeSourceItem[],
  focusedIds?: ReadonlySet<string>,
): CodeSourceItem[] {
  const selected = new Map<string, CodeSourceItem>();
  const implementation: CodeSourceItem[] = [];
  const remaining: CodeSourceItem[] = [];
  for (const item of items) {
    if (focusedIds?.has(item.id)) selected.set(item.id, item);
    else if (
      item.provenance === "github" &&
      item.role === "target" &&
      item.side === "new" &&
      githubComparisonPriority(item.path) === 0
    )
      implementation.push(item);
    else remaining.push(item);
  }
  // A later file explicitly requested first must not lose its place to an
  // earlier inventory entry merely because the latter was collected first.
  const ordered: CodeSourceItem[] = [];
  for (const id of focusedIds ?? []) {
    const material = selected.get(id);
    if (material) ordered.push(material);
  }
  return ordered.concat(implementation, remaining);
}

export function pullEvidenceOrder(
  items: readonly CodeSourceItem[],
  focusedIds: ReadonlySet<string>,
  focusBudget: number,
): CodeSourceItem[] {
  const ordered = githubEvidenceOrder(items, focusedIds);
  if (ordered.reduce((n, item) => n + item.text.length, 0) > focusBudget) {
    // With a tight projection, an early bulky head must not hide both sides
    // of every other changed implementation. Keep explicit read order first.
    const compactLimit = focusBudget / 8;
    const smallOld = new Map(
      ordered
        .filter(
          (item) =>
            item.side === "old" &&
            item.role === "target" &&
            item.complete &&
            item.text.length <= compactLimit,
        )
        .map((item) => [item.path, item]),
    );
    const preferred = new Set(ordered.filter((item) => focusedIds?.has(item.id)));
    for (const head of ordered) {
      if (
        head.side !== "new" ||
        head.role !== "target" ||
        !head.complete ||
        head.text.length > compactLimit ||
        githubComparisonPriority(head.path) !== 0
      )
        continue;
      const old = smallOld.get(head.path);
      if (old) {
        preferred.add(head);
        preferred.add(old);
      }
    }
    return [...preferred, ...ordered.filter((item) => !preferred.has(item))];
  }
  return ordered;
}

export function prioritizePullEvidence(
  source: SourceSnapshot,
  focusedIds: Set<string>,
  references: readonly { id: string }[],
  requirements: readonly { source: string }[],
  requiredFollowUps: readonly string[],
  budget: number,
  saved: boolean,
): void {
  // Keep the selected caller/baseline first, then the actual sources of
  // contracts and follow-ups before unrelated changed files consume space.
  for (const { id } of references) focusedIds.add(id);
  for (const { source: origin } of requirements) focusedIds.add(origin);
  for (const id of requiredFollowUps) focusedIds.add(id);
  if (!saved) {
    const paths = source.items.map(({ path }) => path);
    const journals = new Set(
      migrationJournals(
        source.items.filter(({ role }) => role === "target").map(({ path }) => path),
        paths,
      ),
    );
    // A small pinned registration list can settle a question that the
    // changed SQL by itself cannot. Keep both sides and the migration;
    // a large manifest still needs an explicit targeted read.
    const compactLimit = budget / 4;
    for (const item of source.items) {
      if (
        item.text.length <= compactLimit &&
        (journals.has(item.path) || (item.role === "target" && /\.sql$/i.test(item.path)))
      )
        focusedIds.add(item.id);
    }
  }
}
