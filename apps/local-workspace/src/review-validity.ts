import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ChangeCoverage } from "./reading-material-gaps.js";

type ReviewIssue = { code: string; message: string; path?: string };
export type ReviewObservation = {
  /** Absent in older snapshots; an unclassified note must not become a finding. */
  kind?:
    | "finding"
    | "minor"
    | "existing"
    | "conditional"
    | "question"
    | "author"
    | "coverage"
    | "concern"
    | "note";
  /** Which assessed field supplied this text; absent in older projections. */
  origin?: "problem" | "pending" | "summary" | "verdict" | "followUp";
  text: string;
  citations: { evidenceId: string; location: string }[];
  reference?: boolean;
  disputed?: boolean;
};
export type ReviewState<T = unknown> = {
  status: "idle" | "running" | "completed" | "partial" | "failed" | "cancelled";
  report: T | null;
  text: string | null;
  bodyFormat?: "model-paragraphs" | "action-brief";
  /** Display-only entries from a protocol-assessed result. Never an evaluation or planning input. */
  observations?: ReviewObservation[];
  /** Collection/projection facts retained before discarding an unusable formal report. */
  materialGaps?: string;
  changeCoverage?: ChangeCoverage | string;
  issues: readonly ReviewIssue[] | null;
};

export const invalidEvaluationMessage = "本次审查没有形成可信的结论，请重新评价。";

export const pinnedSourceLimitation =
  "本次正式评价复用了先前已固定的来源版本、评价计划与证据投影，未重新核验当前来源。";

const isMismatch = (issue: ReviewIssue) =>
  issue.code === "report_mismatch" ||
  issue.code === "schema" ||
  (issue.code !== "missing_verdict" &&
    /^\$\.(?:summary|problems|pending|followUps|verdicts)(?:\[|\.|$)/.test(issue.path ?? ""));

// A partial attempt can retain legal entries after rejecting an inconsistent claim.
// Its report and identity can therefore pass protocol validation despite the original error.
export function hasEvaluationMismatch(
  report: CodeEvaluationReport | null,
  hostIssues?: readonly ReviewIssue[] | null,
): boolean {
  return !!(
    hostIssues?.some(isMismatch) ||
    report?.issues.some(isMismatch) ||
    report?.execution?.attempts.some((attempt) => attempt.issues?.some(isMismatch))
  );
}

/** Drop raw attempts, audit prose and authority. Only the host's separate reading may survive. */
export function rejectedEvaluation(
  review: ReviewState<CodeEvaluationReport>,
): ReviewState<CodeEvaluationReport> | null {
  const report = review.report;
  if (!hasEvaluationMismatch(report, review.issues)) return null;
  const observations = !report && !review.text ? review.observations : undefined;
  return {
    status:
      review.status === "cancelled"
        ? "cancelled"
        : observations?.length && review.status === "partial"
          ? "partial"
          : "failed",
    ...(observations?.length ? { observations } : {}),
    report: null,
    text: null,
    issues: [
      ...(review.issues ?? []),
      ...(report?.issues ?? []),
      ...(report?.execution?.attempts.flatMap((attempt) => attempt.issues ?? []) ?? []),
    ],
  };
}
