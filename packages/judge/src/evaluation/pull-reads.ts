import type { SourceReadRequest, SourceSession } from "../sources/types.js";

export function pullRoundReadLimit(
  slots: number,
  remainingRounds: number,
  maxReads: number,
): number {
  return remainingRounds === 0 || slots <= 0
    ? 0
    : Math.min(maxReads, Math.max(1, Math.floor(slots / remainingRounds)));
}

export function promoteGithubRead(
  session: SourceSession,
  request: SourceReadRequest,
  previousLength: number,
  roundFocus: Set<string>,
): void {
  if (request.kind === "list" || !session.snapshot.comparisons.length) return;
  // Promote an exact requested excerpt, including a deduplicated full read
  // of an item that was withheld by the previous prompt's character limit.
  const side = request.side === "old" ? "old" : "new";
  for (const [index, item] of session.snapshot.items.entries()) {
    if (request.kind === "search") {
      // Only promote results actually acquired by this bounded search;
      // other files in the searched directory are not evidence of a hit.
      if (item.provenance === "github" && index >= previousLength) roundFocus.add(item.id);
      continue;
    }
    if (
      item.provenance === "github" &&
      item.path === request.path &&
      item.side === side &&
      (index >= previousLength ||
        (item.startLine === (request.startLine ?? 1) &&
          (request.endLine === undefined ? item.complete : item.endLine === request.endLine)))
    )
      roundFocus.add(item.id);
  }
}
