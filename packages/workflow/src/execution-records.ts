import type {
  Identity,
  WorkflowAuthorization,
  WorkflowPermission,
  WorkflowPlan,
  WorkflowRecordChain,
  WorkflowWorkspace,
} from "@lorelum/judge-protocol";
import {
  buildWorkflowRecordChain,
  identityOf,
  validateWorkflowPermission,
  workflowWorkspaceIdentity,
} from "@lorelum/judge-protocol";
import type { EvidenceReviewResult } from "./evidence-review.js";
import type {
  ExecutionPermission,
  ExecutionUsage,
  VerificationConfiguration,
} from "./execution.js";
import type { WorkspaceCandidateReview } from "./workspace.js";
export type ApprovedVerificationRecord = NonNullable<WorkflowPermission["verification"]>;

/** Capture the approved serializable facts while calibration is still current. */
export function captureVerificationRecord(
  input: VerificationConfiguration,
): ApprovedVerificationRecord {
  const result = identityOf("workflow-review-configuration/v1", {
    input: input.review.input,
    ...(input.review.gate === undefined ? {} : { gate: input.review.gate }),
  });
  if (!result.ok) throw new Error("Cannot identify review configuration");
  return {
    schema: "workflow-verification/v1",
    checks: [...input.checks],
    reviewConfigurationIdentity: result.identity,
  };
}

export interface CapturedWorkspace {
  readonly workspace: WorkflowWorkspace;
  readonly identity: Identity;
}

export function captureWorkspaceRecord(review: WorkspaceCandidateReview): CapturedWorkspace {
  const workspace: WorkflowWorkspace = {
    schema: "workflow-workspace/v1",
    sourceIdentity: review.identity,
    gitIdentity: review.gitIdentity,
    rootIdentity: review.rootIdentity,
    directories: review.directories.map(({ path, mode }) => ({ path, mode })),
    files: review.candidates.map((item) => ({
      path: item.path,
      source: item.origin,
      excluded: item.status === "excluded",
      exclusionReason: item.exclusionReason,
      status: item.status === "excluded" ? "unknown" : item.status,
      contentIdentity: item.contentIdentity,
      mode: item.mode,
    })),
  };
  const workspaceId = workflowWorkspaceIdentity(workspace);
  if (!workspaceId.ok)
    throw new Error(`Invalid workspace record: ${JSON.stringify(workspaceId.issues)}`);
  return { workspace, identity: workspaceId.identity };
}

export function capturePermissionRecord(
  permission: ExecutionPermission,
  workspaceIdentity: Identity,
  verification: ApprovedVerificationRecord | null,
): WorkflowPermission {
  const verificationId = verification ? identityOf("workflow-verification/v1", verification) : null;
  if (verificationId && !verificationId.ok)
    throw new Error("Cannot identify verification configuration");
  const result = validateWorkflowPermission({
    ...permission,
    schema: "workflow-authorization/v1",
    workspaceIdentity,
    expiresAt: new Date(permission.expiresAt).toISOString(),
    verification,
    verificationIdentity: verificationId?.ok ? verificationId.identity : null,
  });
  if (!result.ok) throw new TypeError(`Invalid permission: ${JSON.stringify(result.issues)}`);
  return result.value;
}

/** Produce protocol records only from actual host decisions and collected evidence. */
export function createExecutionRecords(input: {
  readonly plan: WorkflowPlan;
  readonly workspaceRecord: CapturedWorkspace;
  readonly authorization: WorkflowAuthorization;
  readonly evidence?: EvidenceReviewResult;
  readonly candidateIdentity?: string;
  readonly status: "completed" | "failed" | "cancelled" | "timed_out";
  readonly stopReason: string;
  readonly usage: ExecutionUsage;
  readonly diff: string;
  readonly reviewIdentity: string | null;
  readonly gateIdentity: string | null;
  readonly quality: "pass" | "fail" | "unknown";
  readonly unknowns: readonly string[];
}): WorkflowRecordChain {
  const { workspace, identity: workspaceIdentity } = input.workspaceRecord;
  const { authorization } = input;
  const candidateIdentity = input.evidence?.candidateIdentity ?? input.candidateIdentity ?? null;
  const checked = buildWorkflowRecordChain({
    plan: input.plan,
    workspace,
    authorization,
    execution: {
      schema: "workflow-execution/v1",
      planIdentity: authorization.planIdentity,
      planRevision: authorization.planRevision,
      workspaceIdentity,
      status: input.status,
      stopReason: input.stopReason,
      usage: input.usage,
    },
    evidence: {
      schema: "workflow-evidence/v1",
      candidateIdentity,
      checks: input.evidence
        ? input.evidence.checks.map(({ spec, result }) => ({ spec, result }))
        : (authorization.verification?.checks ?? []).map((spec) => ({
            spec,
            result: { status: "not_started", exitCode: null, stdout: "", stderr: "" },
          })),
    },
    report: {
      schema: "workflow-report/v1",
      planIdentity: authorization.planIdentity,
      candidateIdentity,
      reviewIdentity: input.reviewIdentity,
      gateIdentity: input.gateIdentity,
      diff: input.diff,
      quality:
        input.quality === "pass" ? "passed" : input.quality === "fail" ? "failed" : "unknown",
      checks: input.evidence?.completeness ?? "incomplete",
      enforcement: input.evidence?.enforcement ?? "ineligible",
      unknowns: [...input.unknowns],
    },
  });
  if (!checked.ok)
    throw new Error(`Invalid workflow record chain: ${JSON.stringify(checked.issues)}`);
  return checked.value;
}
