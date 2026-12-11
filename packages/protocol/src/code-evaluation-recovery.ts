import {
  type CodeEvaluationReport,
  type CodeSourceItem,
  codeSourceLines,
  type EvidenceRecovery,
  projectVisibleCodeSource,
} from "./code-evaluation.js";
import { identityOf } from "./identity.js";

export const recoverySourceIdentity = (parentSourceIdentity: string, item: CodeSourceItem) =>
  identityOf("lorelum.judge.supplemental-source/v1", { parentSourceIdentity, item });

/** Evidence is a verbatim original-line range. An interpretation is still a model judgment. */
export function quotesRecoveryItem(
  item: CodeSourceItem,
  observation: NonNullable<EvidenceRecovery["observation"]>,
): boolean {
  const { startLine, endLine, quote } = observation;
  return (
    Number.isSafeInteger(startLine) &&
    Number.isSafeInteger(endLine) &&
    startLine >= item.startLine &&
    endLine >= startLine &&
    endLine <= item.endLine &&
    quote.trim().length > 0 &&
    codeSourceLines(item.text)
      .slice(startLine - item.startLine, endLine - item.startLine + 1)
      .join("\n") === quote
  );
}

/** This checks the record's bindings; a content hash alone does not authenticate provenance. */
export function matchesRecoveryRecord(
  report: CodeEvaluationReport,
  recovery: EvidenceRecovery,
): boolean {
  const { item } = recovery;
  const parent = report.result?.pending.find((entry) => entry.id === recovery.pendingId);
  const read = parent?.read;
  const pin = report.source.comparisons[0];
  if (
    parent?.kind !== "evidence" ||
    (item.side !== "old" && item.side !== "new") ||
    !pin ||
    report.source.comparisons.length !== 1 ||
    pin.kind !== "pull:merge-base" ||
    recovery.planIdentity !== report.planIdentity ||
    recovery.formalInputIdentity !== report.execution?.inputIdentity ||
    !report.source.discovered.includes(item.path) ||
    item.provenance !== "github" ||
    (item.role !== "target" && item.role !== "context") ||
    item.version !== (item.side === "old" ? pin.mergeBase : pin.head) ||
    item.endLine < item.startLine ||
    codeSourceLines(item.text).length !== item.endLine - item.startLine + 1 ||
    (recovery.responseIdentity && !recovery.requestIdentity) ||
    (recovery.observation &&
      (!recovery.responseIdentity || !quotesRecoveryItem(item, recovery.observation)))
  )
    return false;
  if (read) {
    if (
      item.path !== read.path ||
      item.side !== read.side ||
      item.startLine !== read.startLine ||
      item.endLine > read.endLine
    )
      return false;
  } else {
    // Without an explicit selector, no new source is authorized. Bind the
    // entire excerpt to a cited, already acquired item and an unseen line.
    const bundle = report.execution?.attempts.find((attempt) => attempt.result)?.evidenceBundle;
    if (
      item.endLine - item.startLine >= 24 ||
      !report.source.items.some((prior) => {
        if (
          !parent.evidenceIds.includes(prior.id) ||
          prior.provenance !== "github" ||
          prior.role !== item.role ||
          prior.path !== item.path ||
          prior.side !== item.side ||
          prior.startLine > item.startLine ||
          prior.endLine < item.endLine ||
          (item.complete &&
            (!prior.complete ||
              prior.startLine !== item.startLine ||
              prior.endLine !== item.endLine))
        )
          return false;
        const render = bundle?.items.find(({ id }) => id === prior.id)?.render;
        if (render?.state !== "truncated") return false;
        const shown = projectVisibleCodeSource(prior, render, "escaped").completeLines;
        for (let line = item.startLine; line <= item.endLine; line++)
          if (!shown.has(line)) return true;
        return false;
      })
    )
      return false;
  }
  for (const prior of report.source.items) {
    if (prior.path !== item.path || prior.side !== item.side) continue;
    if (prior.contentIdentity !== item.contentIdentity || prior.version !== item.version)
      return false;
    const start = Math.max(prior.startLine, item.startLine),
      end = Math.min(prior.endLine, item.endLine);
    if (start <= end) {
      const excerpt = (s: CodeSourceItem) =>
        codeSourceLines(s.text)
          .slice(start - s.startLine, end - s.startLine + 1)
          .join("\n");
      if (excerpt(prior) !== excerpt(item)) return false;
    }
  }
  const identity = recoverySourceIdentity(report.sourceIdentity, item);
  return identity.ok && identity.identity === recovery.sourceIdentity;
}
