import type { WorkflowAuthorization, WorkflowPlan } from "@lorelum/judge-protocol";
import { composeEvidenceReport, type EvidenceReviewResult } from "./evidence-review.js";
import type {
  ExecutionDiff,
  ExecutionObservation,
  ExecutionUsage,
  ImplementationReasonCode,
  ImplementationResult,
} from "./execution.js";
import { type CapturedWorkspace, createExecutionRecords } from "./execution-records.js";
import type { CandidateComparison } from "./frozen-candidate.js";

export type ExecutionTerminal =
  | { status: "completed"; reasonCode: null; reason: string; evidence: EvidenceReviewResult }
  | {
      status: "cancelled" | "timed_out" | "failed";
      reasonCode: ImplementationReasonCode;
      reason: string;
      evidence?: EvidenceReviewResult;
      candidateIdentity?: string;
    };

export function finalizeExecution(input: {
  plan: WorkflowPlan;
  workspaceRecord: CapturedWorkspace;
  authorization: WorkflowAuthorization;
  workspaceRoot: string | null;
  removeWorkspace: (() => Promise<void>) | null;
  terminal: ExecutionTerminal;
  diff: ExecutionDiff;
  comparison?: CandidateComparison;
  cleanupErrors: readonly string[];
  usage: ExecutionUsage;
  observations: readonly ExecutionObservation[];
}): ImplementationResult {
  const { terminal, diff, usage, cleanupErrors } = input;
  const { status } = terminal;
  const reason = [terminal.reason, ...cleanupErrors].join("; ");
  const evidence =
    status !== "completed" && terminal.evidence
      ? {
          ...terminal.evidence,
          enforcement: "ineligible" as const,
          stopReason: terminal.evidence.stopReason ?? terminal.reason,
          stopReasonCode: terminal.evidence.stopReasonCode ?? terminal.reasonCode,
        }
      : terminal.evidence;
  const detailReport =
    evidence &&
    composeEvidenceReport(
      {
        planIdentity: input.authorization.planIdentity,
        planRevision: input.authorization.planRevision,
        workspaceIdentity: input.workspaceRecord.workspace.sourceIdentity,
        diff: diff.status === "available" ? diff.text : null,
        changes: input.comparison?.changes ?? null,
        deleted: input.comparison?.deleted ?? null,
        totalUsage: usage,
      },
      evidence,
    );
  const result: ImplementationResult = {
    ...(status === "completed"
      ? { status, reasonCode: null }
      : { status, reasonCode: terminal.reasonCode }),
    reason,
    diff,
    usage,
    workspaceRoot: input.workspaceRoot,
    removeWorkspace: input.removeWorkspace,
    observations: input.observations,
    ...(evidence ? { evidence } : {}),
    ...(detailReport ? { detailReport } : {}),
  };
  const candidateIdentity =
    evidence?.candidateIdentity ??
    ("candidateIdentity" in terminal ? terminal.candidateIdentity : undefined);
  const unknowns = detailReport?.unknowns ?? [
    ...(candidateIdentity === undefined ? ["candidate snapshot unavailable"] : []),
    "independent checks not completed",
    "review unavailable",
    "gate unavailable",
    ...(terminal.reasonCode === null ? [] : [terminal.reasonCode]),
  ];
  try {
    const records = createExecutionRecords({
      plan: input.plan,
      workspaceRecord: input.workspaceRecord,
      authorization: input.authorization,
      status,
      stopReason: `${terminal.reasonCode ?? "completed"}${cleanupErrors.length ? "; cleanup unavailable" : ""}`,
      usage,
      ...(evidence ? { evidence } : {}),
      ...(candidateIdentity === undefined ? {} : { candidateIdentity }),
      diff: diff.status === "available" ? diff.text : "",
      reviewIdentity: detailReport?.reviewIdentity ?? null,
      gateIdentity: detailReport?.gateIdentity ?? null,
      quality:
        detailReport?.quality === "pass" || detailReport?.quality === "fail"
          ? detailReport.quality
          : "unknown",
      unknowns: diff.status === "available" ? unknowns : [...unknowns, "diff unavailable"],
    });
    return { ...result, records };
  } catch (error) {
    const recordError = error instanceof Error ? error.message : "Unknown record error";
    return { ...result, reason: `${reason}; record unavailable: ${recordError}` };
  }
}
