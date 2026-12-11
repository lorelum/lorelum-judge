import type { CodeEvaluationReport, CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";
import type { ChangeCoverage } from "./reading-material-gaps.js";
import { observationBrief } from "./reading-observation-brief.js";
import {
  hasEvaluationMismatch,
  invalidEvaluationMessage,
  type ReviewObservation,
  type ReviewState,
} from "./review-validity.js";

type Result = NonNullable<CodeEvaluationReport["result"]>;
type Attempt = NonNullable<CodeEvaluationReport["execution"]>["attempts"][number];
type Issues = ReviewState["issues"];
type Kind = NonNullable<ReviewObservation["kind"]>;
type Origin = NonNullable<ReviewObservation["origin"]>;
const indexedEntry = /^\$\.(summary|problems|pending|followUps|verdicts)\[(\d+)\](?:\.(.*))?$/;
const ranks = { high: 0, medium: 1, low: 2 } as const;
const attribution = {
  introduced: "本次改动引入",
  amplified: "本次改动加重或暴露了原有问题",
  pre_existing: "改动前已存在",
  undetermined: "不能确定是否由本次改动引起",
  not_applicable: "不归因于本次改动",
} as const;
const followUp = {
  supported: "已有依据支持这条意见",
  conditional: "这条意见在一定条件下成立",
  unsupported: "现有材料不支持这条意见",
  unresolved: "这条意见仍无法确认",
  resolved: "复查时已不再出现原问题",
  persists: "复查时原问题仍存在",
} as const;

// Diagnostic paths name original entries, not positions in the compacted result.
function rejectedReferences(issues: Issues, raw?: unknown) {
  const references = new Set<string>();
  const original = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const issue of issues ?? []) {
    const match = indexedEntry.exec(issue.path ?? "");
    if (!match) continue;
    const collection = match[1]!;
    const index = match[2]!;
    references.add(`$.${collection.toLowerCase()}[${index}]`);
    if (collection === "problems") references.add(`p${Number(index) + 1}`);
    // Assessment can retain a pending question after rejecting only its read selector.
    if (collection === "pending" && (match[3] === "read" || match[3]?.startsWith("read.")))
      continue;
    const entries = original[collection];
    const entry: unknown = Array.isArray(entries) ? entries[Number(index)] : undefined;
    if (!entry || typeof entry !== "object") continue;
    if ("id" in entry && typeof entry.id === "string" && entry.id.trim())
      references.add(entry.id.toLowerCase());
    if (
      collection === "problems" &&
      "title" in entry &&
      typeof entry.title === "string" &&
      entry.title.trim()
    )
      references.add(entry.title.trim().toLowerCase());
  }
  return references;
}

// Discard the entire dependent entry, without separating any part of its rationale from its qualification.
function citesRejected(text: string, references: ReadonlySet<string>): boolean {
  if (!references.size) return false;
  const value = text.toLowerCase();
  for (const reference of references) {
    for (
      let offset = value.indexOf(reference);
      offset >= 0;
      offset = value.indexOf(reference, offset + reference.length)
    ) {
      if (
        !/[\w-]/.test(value[offset - 1] ?? "") &&
        !/[\w-]/.test(value[offset + reference.length] ?? "")
      )
        return true;
    }
  }
  return false;
}

function location(
  path: string,
  side: CodeSourceItem["side"],
  start?: number,
  end?: number,
  version?: string,
) {
  const range =
    start === undefined
      ? ""
      : end === undefined || start === end
        ? `:${start}`
        : `:${start}–${end}`;
  const sideLabel = side === "old" ? "修改前" : side === "new" ? "修改后" : "";
  const revision = sideLabel && version ? `${sideLabel}，${version}` : sideLabel || version;
  return revision ? `${path}${range}（${revision}）` : `${path}${range}`;
}

function lines(...parts: string[]): string {
  return [...new Set(parts.map((part) => part.trim()).filter(Boolean))].join("\n");
}

export function projectObservations(report: CodeEvaluationReport, result: Result, local?: Attempt) {
  const sources = new Map(report.source.items.map((item) => [item.id, item]));
  const rejected = rejectedReferences(local?.issues ?? null, local?.rawResult);
  const visible = new Set<string>();
  const conflicts = new Set<string>();
  for (const attempt of local ? [local] : (report.execution?.attempts ?? [])) {
    for (const item of attempt.evidenceBundle?.items ?? []) {
      if (item.status === "contradiction") {
        conflicts.add(item.id);
        for (const id of item.conflictsWith ?? []) conflicts.add(id);
      }
      if (
        local &&
        (item.status === "present" || item.status === "contradiction") &&
        item.render &&
        item.render.state !== "withheld" &&
        item.render.renderedLength > 0
      ) {
        visible.add(item.id);
      }
    }
  }
  const observations: ReviewObservation[] = [];
  const append = (
    origin: Origin,
    kind: Kind,
    text: string,
    evidenceIds: readonly string[],
    locations: CodeProblem["locations"] = [],
  ) => {
    if (!text || citesRejected(text, rejected)) return;
    const needsEvidence = origin !== "pending" && kind !== "question";
    if (!evidenceIds.length && needsEvidence) return;
    const citations: ReviewObservation["citations"] = [];
    let reference = false;
    let disputed = false;
    for (const id of new Set(evidenceIds)) {
      const source = sources.get(id);
      if (!source || (local && !visible.has(id))) return;
      const fromReference = source.role === "requirement" || source.role === "opinion";
      reference ||= fromReference;
      disputed ||= conflicts.has(id);
      const ranges = locations.filter(({ itemId }) => itemId === id);
      for (const { startLine, endLine } of ranges) {
        if (
          fromReference ||
          startLine < source.startLine ||
          endLine > source.endLine ||
          endLine < startLine
        )
          return;
        citations.push({
          evidenceId: id,
          location: location(source.path, source.side, startLine, endLine),
        });
      }
      if (!ranges.length) {
        const place =
          origin === "problem" && !fromReference && !source.complete
            ? location(source.path, source.side, source.startLine, source.endLine)
            : location(source.path, source.side);
        citations.push({ evidenceId: id, location: place });
      }
    }
    observations.push({
      origin,
      kind,
      text,
      citations,
      ...(reference ? { reference } : {}),
      ...(disputed ? { disputed } : {}),
    });
  };

  const comparison = report.source.comparisons.length > 0;
  const measured =
    local &&
    new Set(
      local.verdicts
        ?.filter((v) => v.verdict !== "unknown" && v.verdict !== "insufficient")
        .map((v) => v.criterionId),
    );
  for (const problem of [...result.problems].sort(
    (a, b) => ranks[a.severity] - ranks[b.severity],
  )) {
    if (measured && (!measured.has(problem.criterionId) || !problem.locations.length)) continue;
    if (problem.locations.some(({ itemId }) => !problem.evidenceIds.includes(itemId))) continue;
    const existing =
      comparison && problem.attribution !== "introduced" && problem.attribution !== "amplified";
    const kind = !problem.locations.length
      ? "conditional"
      : existing
        ? "existing"
        : problem.severity === "low"
          ? "minor"
          : "finding";
    const text = lines(problem.title, problem.condition, problem.impact, problem.rationale);
    append(
      "problem",
      kind,
      comparison ? `${attribution[problem.attribution]}：${text}` : text,
      problem.evidenceIds,
      problem.locations,
    );
  }
  const recovery = local ? undefined : report.evidenceRecovery;
  for (const item of result.pending) {
    const read =
      item.read &&
      `补查 ${location(item.read.path, item.read.side, item.read.startLine, item.read.endLine)}。`;
    const observation = recovery?.pendingId === item.id ? recovery.observation : undefined;
    const supplemental =
      observation && recovery
        ? [
            `已补读 ${location(
              recovery.item.path,
              recovery.item.side,
              observation.startLine,
              observation.endLine,
              recovery.item.version,
            )}`,
            observation.interpretation,
            observation.quote,
          ].join("\n")
        : undefined;
    const question = lines(item.question, item.reason);
    append(
      "pending",
      item.kind === "author" || item.kind === "coverage" ? item.kind : "question",
      [question, supplemental ?? read].filter(Boolean).join("\n"),
      item.evidenceIds,
    );
  }
  for (const v of result.verdicts) {
    const gap = v.verdict === "unknown" || v.verdict === "insufficient";
    const concern = v.verdict === "weak" || v.verdict === "unmet" || v.verdict === "worse";
    if (v.rationale)
      append(
        "verdict",
        gap ? "question" : concern ? "concern" : "note",
        v.rationale.trim(),
        v.evidenceIds,
      );
  }
  // Linked paragraphs remain in the formal record. They do not add to or override structured findings.
  for (const entry of result.summary)
    if (!entry.problemIds.length) append("summary", "note", entry.text.trim(), entry.evidenceIds);
  for (const item of result.followUps) {
    if (citesRejected(item.reference, rejected)) continue;
    append(
      "followUp",
      item.outcome === "unresolved" ? "question" : "note",
      `${sources.get(item.reference)?.path ?? item.reference}：${followUp[item.outcome]}。${item.rationale}`,
      item.evidenceIds,
    );
  }
  return observations;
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
  const [attempt] = attempts;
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
  const observations = projectObservations(report, result, attempt);
  if (!observations.length) return;
  const citationsOnly = attempt.issues.every(
    (issue) =>
      issue.code === "report_mismatch" && /^\$\.summary\[\d+\]\.evidenceIds$/.test(issue.path),
  );
  return { observations, status: citationsOnly ? ("partial" as const) : ("failed" as const) };
}

/** Locally assessed observations are display-only and carry no formal report authority. */
export function readObservations(
  observations: readonly ReviewObservation[],
  issues: Issues,
  scope?: string,
  coverage?: ChangeCoverage | string,
) {
  const rejected = rejectedReferences(issues);
  const usable = rejected.size
    ? observations.filter((entry) => !citesRejected(entry.text, rejected))
    : observations;
  return usable.length
    ? observationBrief(usable, { partial: true, coverage, notes: scope ? [scope] : [] })
    : invalidEvaluationMessage;
}
