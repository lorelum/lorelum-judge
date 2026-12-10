import type { CodeEvaluationReport, CodeProblem } from "@lorelum/judge-protocol";
import { adviceFrom, attribution } from "./reading-finding.js";
import {
  independentText,
  observationBrief,
  questionsPremise,
} from "./reading-observation-brief.js";
import {
  hasEvaluationMismatch,
  type ReviewObservation,
  type ReviewState,
} from "./review-validity.js";

type Issues = ReviewState["issues"];
type Kind = NonNullable<ReviewObservation["kind"]>;
const indexedEntry = /^\$\.(summary|problems|pending|followUps|verdicts)\[(\d+)\](?:\.(.*))?$/;
const ranks = { high: 0, medium: 1, low: 2 } as const;
const followUp = {
  supported: "已有依据支持这条意见",
  conditional: "这条意见在一定条件下成立",
  unsupported: "现有材料不支持这条意见",
  unresolved: "这条意见仍无法确认",
  resolved: "复查时已不再出现原问题",
  persists: "复查时原问题仍存在",
} as const;

// Original ordinals identify rejected entries. Never index the compacted result by them.
function rejectedIds(issues: Issues, raw?: unknown): Set<string> {
  const ids = new Set<string>();
  const original = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const issue of issues ?? []) {
    const match = indexedEntry.exec(issue.path ?? "");
    if (!match) continue;
    const [, collection, index] = match;
    if (collection === "problems") ids.add(`p${Number(index) + 1}`);
    if (collection !== "problems" && collection !== "pending" && collection !== "followUps")
      continue;
    const entries = original[collection];
    const entry: unknown = Array.isArray(entries) ? entries[Number(index)] : undefined;
    if (
      entry &&
      typeof entry === "object" &&
      "id" in entry &&
      typeof entry.id === "string" &&
      entry.id.trim()
    )
      ids.add(entry.id.toLowerCase());
  }
  return ids;
}

/** Extract local observations from the Judge's assessed output while the host still owns the report. */
export function assessedObservations(report: CodeEvaluationReport) {
  const attempts = report.execution?.attempts;
  if (
    report.status !== "partial" ||
    !report.result ||
    attempts?.length !== 1 ||
    hasEvaluationMismatch(null, report.issues)
  )
    return;
  const attempt = attempts[0];
  const result = attempt.result;
  if (
    attempt.status !== "partial" ||
    !attempt.issues?.length ||
    !result ||
    !attempt.evidenceBundle ||
    !attempt.issues.every((issue) => indexedEntry.test(issue.path)) ||
    (result !== report.result && JSON.stringify(result) !== JSON.stringify(report.result))
  )
    return;
  const ids = rejectedIds(attempt.issues, attempt.rawResult);
  const sources = new Map(report.source.items.map((s) => [s.id, s]));
  const shown = new Set<string>();
  const conflicts = new Set<string>();
  for (const item of attempt.evidenceBundle.items) {
    if (item.status === "contradiction") {
      conflicts.add(item.id);
      for (const id of item.conflictsWith ?? []) conflicts.add(id);
    }
    if (
      (item.status === "present" || item.status === "contradiction") &&
      item.render &&
      item.render.state !== "withheld" &&
      item.render.renderedLength > 0
    )
      shown.add(item.id);
  }
  const observations: ReviewObservation[] = [];
  const append = (
    origin: NonNullable<ReviewObservation["origin"]>,
    kind: Kind,
    text: string,
    evidence: readonly string[],
    locations: CodeProblem["locations"] = [],
  ) => {
    text = independentText(text, ids, origin === "problem" || origin === "pending");
    if (!text || (!evidence.length && kind !== "question")) return;
    const citations: ReviewObservation["citations"] = [];
    let reference = false;
    let disputed = false;
    for (const id of new Set(evidence)) {
      const source = sources.get(id);
      if (!source || !shown.has(id)) return;
      reference ||= source.role === "requirement" || source.role === "opinion";
      disputed ||= conflicts.has(id);
      const side = source.side === "old" ? "（修改前）" : source.side === "new" ? "（修改后）" : "";
      const ranges = locations.filter((loc) => loc.itemId === id);
      if (!ranges.length) citations.push({ evidenceId: id, location: `${source.path}${side}` });
      for (const { startLine, endLine } of ranges) {
        if (
          startLine < source.startLine ||
          endLine > source.endLine ||
          endLine < startLine ||
          source.role === "requirement" ||
          source.role === "opinion"
        )
          return;
        const end = endLine === startLine ? "" : `–${endLine}`;
        citations.push({ evidenceId: id, location: `${source.path}:${startLine}${end}${side}` });
      }
    }
    if (reference || disputed) {
      if (kind !== "question") kind = "conditional";
      if (reference) text = `引用了意见或要求，尚待独立核实：${text}`;
      if (disputed) text = `所引材料存在冲突，尚待核实：${text}`;
    }
    observations.push({ origin, kind, text, citations });
  };
  const comparison = report.source.comparisons.length > 0;
  const measured = new Set(
    attempt.verdicts
      ?.filter((v) => v.verdict !== "unknown" && v.verdict !== "insufficient")
      .map((v) => v.criterionId),
  );
  for (const problem of [...result.problems].sort(
    (a, b) => ranks[a.severity] - ranks[b.severity],
  )) {
    if (!measured.has(problem.criterionId)) continue;
    if (
      !problem.locations.length ||
      problem.locations.some((location) => !problem.evidenceIds.includes(location.itemId))
    )
      continue;
    const context =
      comparison && problem.attribution !== "introduced" && problem.attribution !== "amplified";
    const open = result.pending.some(
      (p) =>
        p.criterionId === problem.criterionId &&
        p.evidenceIds.some((id) => problem.evidenceIds.includes(id)) &&
        questionsPremise(`${problem.title}\n${problem.condition}`, `${p.question}\n${p.reason}`),
    );
    const kind = context
      ? "note"
      : open
        ? "conditional"
        : problem.severity === "low"
          ? "minor"
          : "finding";
    const title = comparison
      ? `${attribution[problem.attribution]}：${problem.title}`
      : problem.title;
    const parts = [title, problem.condition, problem.impact, problem.rationale];
    for (const paragraph of result.summary) {
      if (
        paragraph.problemIds.length !== 1 ||
        paragraph.problemIds[0] !== problem.id ||
        !paragraph.evidenceIds.length ||
        !paragraph.evidenceIds.every((id) => problem.evidenceIds.includes(id))
      )
        continue;
      for (const advice of adviceFrom(independentText(paragraph.text, ids, true)))
        if (!parts.some((part) => part.includes(advice))) parts.push(advice);
    }
    const text = parts.join("\n");
    append("problem", kind, text, problem.evidenceIds, problem.locations);
  }
  for (const item of result.pending) {
    const owner =
      item.kind === "author" ? "需要作者决定：" : item.kind === "coverage" ? "未覆盖：" : "";
    append("pending", "question", `${owner}${item.question}\n${item.reason}`, item.evidenceIds);
  }
  for (const entry of result.summary) {
    if (!entry.problemIds.length) append("summary", "note", entry.text, entry.evidenceIds);
  }
  for (const v of result.verdicts) {
    if (!v.rationale || !v.evidenceIds.length) continue;
    const gap = v.verdict === "unknown" || v.verdict === "insufficient";
    // Sharing a criterion and a file with a finding is not topic identity:
    // an adverse verdict may be the only record of a second concrete risk.
    append(
      "verdict",
      gap ? "question" : ["weak", "unmet", "worse"].includes(v.verdict) ? "concern" : "note",
      v.rationale,
      v.evidenceIds,
    );
  }
  for (const item of result.followUps) {
    if (ids.has(item.reference.toLowerCase())) continue;
    append(
      "followUp",
      item.outcome === "conditional" || item.outcome === "unresolved" ? "question" : "note",
      `${sources.get(item.reference)?.path ?? item.reference}：${followUp[item.outcome]}。${item.rationale}`,
      item.evidenceIds,
    );
  }
  if (!observations.length) return;
  const citationsOnly = attempt.issues.every(
    (issue) =>
      issue.code === "report_mismatch" && /^\$\.summary\[\d+\]\.evidenceIds$/.test(issue.path),
  );
  return { observations, status: citationsOnly ? ("partial" as const) : ("failed" as const) };
}

/** Read the display-only projection, including records written before field provenance was saved. */
export function readObservations(
  observations: readonly ReviewObservation[],
  issues: Issues,
  scope?: string,
): string {
  const rejected = rejectedIds(issues);
  const independent: ReviewObservation[] = [];
  for (const entry of observations) {
    const text = independentText(entry.text, rejected);
    if (text) independent.push(text === entry.text ? entry : { ...entry, text });
  }
  return observationBrief(independent, scope);
}
