import type { CodeEvaluationReport, CodeProblem } from "@lorelum/judge-protocol";
import { attribution } from "./reading-finding.js";
import {
  hasEvaluationMismatch,
  invalidEvaluationMessage,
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
  const original =
    raw && typeof raw === "object" && "problems" in raw && Array.isArray(raw.problems)
      ? raw.problems
      : [];
  for (const issue of issues ?? []) {
    const index = /^\$\.problems\[(\d+)\]/.exec(issue.path ?? "")?.[1];
    if (index === undefined) continue;
    ids.add(`p${Number(index) + 1}`);
    const entry: unknown = original[Number(index)];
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

function citesRejected(text: string, ids: Set<string>) {
  const lower = text.toLowerCase();
  for (const id of ids) {
    for (let i = lower.indexOf(id); i >= 0; i = lower.indexOf(id, i + id.length))
      if (!/[\w-]/.test(lower[i - 1] ?? "") && !/[\w-]/.test(lower[i + id.length] ?? ""))
        return true;
  }
  return false;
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
    kind: Kind,
    text: string,
    evidence: readonly string[],
    locations: CodeProblem["locations"] = [],
  ) => {
    if (!text.trim() || citesRejected(text, ids) || (!evidence.length && kind !== "question"))
      return;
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
    observations.push({ kind, text, citations });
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
        p.evidenceIds.some((id) => problem.evidenceIds.includes(id)),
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
    const text = [title, problem.condition, problem.impact, problem.rationale].join("\n");
    append(kind, text, problem.evidenceIds, problem.locations);
  }
  for (const item of result.pending) {
    const owner =
      item.kind === "author" ? "需要作者决定：" : item.kind === "coverage" ? "未覆盖：" : "";
    append("question", `${owner}${item.question}\n${item.reason}`, item.evidenceIds);
  }
  for (const entry of result.summary) {
    if (!entry.problemIds.length) append("note", entry.text, entry.evidenceIds);
  }
  for (const v of result.verdicts) {
    if (!v.rationale || !v.evidenceIds.length) continue;
    const gap = v.verdict === "unknown" || v.verdict === "insufficient";
    const covered = result.problems.some(
      (p) =>
        p.criterionId === v.criterionId && p.evidenceIds.some((id) => v.evidenceIds.includes(id)),
    );
    if (gap || !covered)
      append(
        gap ? "question" : ["weak", "unmet", "worse"].includes(v.verdict) ? "concern" : "note",
        v.rationale,
        v.evidenceIds,
      );
  }
  for (const item of result.followUps) {
    if (ids.has(item.reference.toLowerCase())) continue;
    append(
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

const sections = {
  finding: "已定位的问题（限于所列条件和材料）",
  question: "待核实的事项",
  conditional: "条件或依据仍待核实",
  concern: "值得跟进的观察",
  minor: "影响较小的发现",
  note: "其他局部观察",
} as const;
const omitted = {
  problems: "条发现",
  summary: "段摘要",
  pending: "个待核实项",
  verdicts: "项判断",
  followUps: "条复查意见",
} as const;

/** Read the host's display-only projection, including older unclassified notes. */
export function readObservations(
  observations: readonly ReviewObservation[],
  issues: Issues,
): string {
  const groups = new Map<Kind, Set<string>>();
  const rejected = rejectedIds(issues);
  for (const entry of observations) {
    if (!entry.text.trim() || citesRejected(entry.text, rejected)) continue;
    const locations = new Map<string, string>();
    for (const citation of entry.citations) {
      if (!citation.location || !citation.evidenceId) continue;
      const prior = locations.get(citation.location);
      if (prior === undefined) locations.set(citation.location, citation.evidenceId);
      else if (prior !== citation.evidenceId) locations.set(citation.location, "");
    }
    const places = new Set<string>();
    for (const citation of entry.citations) {
      const source = locations.get(citation.location);
      if (source !== undefined && citation.evidenceId)
        places.add(source ? citation.location : `${citation.location} [${citation.evidenceId}]`);
    }
    let kind = entry.kind ?? (entry.text.startsWith("尚待核实：") ? "question" : "note");
    if (!places.size && (kind === "finding" || kind === "minor")) kind = "conditional";
    const text = places.size ? `${entry.text}\n依据：${[...places].join("；")}` : entry.text;
    const lines = groups.get(kind);
    if (lines) lines.add(text);
    else groups.set(kind, new Set([text]));
  }
  const firstQuestion = groups.get("question")?.values().next().value?.split("\n", 1)[0];
  const decision = groups.has("finding")
    ? "先查看已定位问题的触发条件、影响和引用位置。"
    : firstQuestion
      ? /^(需要作者决定|未覆盖)：/.test(firstQuestion)
        ? firstQuestion
        : `先由审查方核实：${firstQuestion}`
      : groups.has("conditional")
        ? "先核实下列条件和依据。"
        : "现有观察只覆盖所列材料。";
  const body = [
    groups.size
      ? `结论：${decision}这是部分评价，不能据此作整体判断或启动规划。`
      : invalidEvaluationMessage,
  ];
  for (const [kind, title] of Object.entries(sections)) {
    const lines = groups.get(kind as Kind);
    if (lines?.size) body.push(`${title}\n• ${[...lines].join("\n• ")}`);
  }
  const skipped = new Set<string>();
  for (const issue of issues ?? []) {
    const m = indexedEntry.exec(issue.path ?? "");
    if (!m) continue;
    const reason =
      m[3] === "attribution"
        ? "改动前后的归因依据未能核实"
        : m[3] === "evidenceIds" || m[3] === "locations"
          ? "所引材料或位置未能核实"
          : "该条目未通过校验";
    skipped.add(`第 ${Number(m[2]) + 1} ${omitted[m[1] as keyof typeof omitted]}：${reason}。`);
  }
  if (skipped.size) body.push(`未采纳的内容\n• ${[...skipped].join("\n• ")}`);
  return body.join("\n\n");
}
