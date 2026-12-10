import type { ProgramChecker, ReviewPorts } from "@lorelum/judge";
import type { WorkflowAuthorization, WorkflowPlan } from "@lorelum/judge-protocol";
import { type EvidenceReviewResult, runEvidenceReviewWithDispatch } from "./evidence-review.js";
import type {
  ExecutionDiff,
  ExecutionLifecycleEvent,
  ExecutionObservation,
  ExecutionPermission,
  ImplementationOptions,
  ImplementationResult,
  VerificationConfiguration,
} from "./execution.js";
import { runActions } from "./execution-actions.js";
import { ExecutionBudget } from "./execution-budget.js";
import { ExecutionDispatch } from "./execution-dispatch.js";
import {
  ExecutionFailure,
  failureCode,
  type ImplementationReasonCode,
} from "./execution-failure.js";
import { type ExecutionTerminal, finalizeExecution } from "./execution-finalizer.js";
import type { CapturedWorkspace } from "./execution-records.js";
import {
  type CandidateComparison,
  collectFailureDiff,
  compareCandidate,
  freezeCandidate,
  type IndependentCandidate,
} from "./frozen-candidate.js";
import type { PlanningSession } from "./session.js";
import {
  closeWorkspaceReview,
  createWorkspaceSnapshot,
  type WorkspaceCandidateReview,
  type WorkspaceSnapshot,
} from "./workspace.js";

type ReviewData = Pick<VerificationConfiguration, "checks"> &
  Omit<VerificationConfiguration["review"], "ports"> &
  Pick<ReviewPorts, "clock" | "nextId">;
export type ApprovedReview =
  | { readonly kind: "none" }
  | (ReviewData & { readonly kind: "llm" })
  | (ReviewData & { readonly kind: "program"; readonly checker: ProgramChecker });

type IndependentReview = Exclude<ApprovedReview, { kind: "none" }>;

const lifecycleReason = {
  authorization_denied: "permission_denied",
  expired: "expired",
  cancelled_or_revoked: "revoked",
  budget_or_timeout: "budget_exceeded",
  precondition_changed: "precondition_changed",
  verification_unavailable: "error",
  error_or_unavailable: "error",
} as const satisfies Record<
  ImplementationReasonCode,
  NonNullable<ExecutionLifecycleEvent["reason"]>
>;

function guardedPorts(review: IndependentReview, dispatch: ExecutionDispatch): ReviewPorts {
  const { budget } = dispatch;
  const common = {
    ...(review.clock === undefined ? {} : { clock: review.clock }),
    ...(review.nextId === undefined ? {} : { nextId: review.nextId }),
  };
  if (review.kind === "program") {
    return {
      ...common,
      checker: async (input) => {
        budget.guard();
        const result = await review.checker(input);
        budget.guard();
        input.signal.throwIfAborted();
        return result;
      },
    };
  }
  return {
    ...common,
    model: {
      generate: async (request) => {
        const response = await dispatch.model(request);
        budget.guard();
        request.signal.throwIfAborted();
        budget.charge("outputBytes", Buffer.byteLength(JSON.stringify(response)));
        return response;
      },
    },
  };
}

async function verify(
  frozen: IndependentCandidate,
  review: IndependentReview,
  dispatch: ExecutionDispatch,
): Promise<EvidenceReviewResult> {
  const { budget } = dispatch;
  if (frozen.disclosureError !== null)
    throw new ExecutionFailure("verification_unavailable", frozen.disclosureError);
  return runEvidenceReviewWithDispatch(
    {
      root: frozen.root,
      candidateIdentity: frozen.identity,
      candidateEvidence: frozen.disclosureFiles,
      checks: review.checks,
      signal: budget.signal,
      onEvent: dispatch.emit,
      guard: budget.guard,
      authorize(stage, check) {
        budget.guard();
        // The approved record already validated command identity, scope and timeout.
        if (stage === "before_check") {
          if (!check) throw new Error("Approved check required");
          budget.checkCommandBudget(check.maxOutputBytes);
        }
      },
      review: {
        input: review.input,
        ports: guardedPorts(review, dispatch),
        ...(review.gate === undefined ? {} : { gate: review.gate }),
      },
    },
    budget.runCommand,
  );
}

export async function runImplementation(input: {
  permission: ExecutionPermission;
  authorization: WorkflowAuthorization;
  plan: WorkflowPlan;
  review: ApprovedReview;
  session: PlanningSession;
  workspace: WorkspaceCandidateReview;
  workspaceRecord: CapturedWorkspace;
  options: ImplementationOptions;
  controller: AbortController;
}): Promise<ImplementationResult> {
  const { plan, permission, authorization, workspaceRecord, review, options } = input;
  let budget: ExecutionBudget;
  try {
    budget = new ExecutionBudget(
      permission,
      input.session,
      input.controller,
      options.signal,
      options.sandbox,
    );
  } catch (error) {
    await closeWorkspaceReview(input.workspace);
    throw error;
  }
  const dispatch = new ExecutionDispatch(budget, options);
  const observations: ExecutionObservation[] = [];
  let snapshot: WorkspaceSnapshot | undefined;
  let frozen: IndependentCandidate | undefined;
  let evidence: EvidenceReviewResult | undefined;
  let comparison: CandidateComparison | undefined;
  let terminal: ExecutionTerminal;
  try {
    try {
      budget.guard();
      if (!permission.disclosures.includes("plan"))
        throw new ExecutionFailure("authorization_denied", "Plan disclosure not authorized");
      if (
        review.kind !== "none" &&
        (!permission.disclosures.includes("review") ||
          !permission.disclosures.includes("command-output"))
      )
        throw new ExecutionFailure(
          "authorization_denied",
          "Review configuration or disclosure not authorized",
        );
      snapshot = await createWorkspaceSnapshot(input.workspace, budget.guard, budget.signal);
      await runActions(snapshot.root, plan, permission, options.runId, dispatch, observations);
      budget.guard();
      if (review.kind === "none")
        throw new ExecutionFailure(
          "verification_unavailable",
          "Independent verification was not authorized",
        );
      const disclosurePaths = permission.disclosures.includes("file-content")
        ? new Set(permission.readPaths)
        : undefined;
      frozen = await freezeCandidate(snapshot.root, budget.guard, disclosurePaths);
      evidence = await verify(frozen, review, dispatch);
      budget.guard();
      comparison = await compareCandidate(snapshot.baseline, frozen, budget.guard);
    } finally {
      budget.finish();
    }
    const reviewed = evidence.review;
    if (evidence.stopReasonCode !== null)
      terminal = {
        status: "failed",
        reason: evidence.stopReason!,
        reasonCode: evidence.stopReasonCode,
        evidence,
      };
    else if (reviewed?.ok && reviewed.value.completeness === "complete")
      terminal = {
        status: "completed",
        reasonCode: null,
        reason: "Independent review completed",
        evidence,
      };
    else {
      const completeness = reviewed?.ok ? reviewed.value.completeness : "failed";
      terminal = {
        status: completeness === "cancelled" ? "cancelled" : "failed",
        reasonCode:
          completeness === "cancelled" ? "cancelled_or_revoked" : "verification_unavailable",
        reason: `Independent review ${completeness}`,
        evidence,
      };
    }
  } catch (error) {
    const signal = budget.signal;
    const status =
      signal.reason?.name === "TimeoutError"
        ? "timed_out"
        : signal.aborted
          ? "cancelled"
          : "failed";
    const cause = signal.aborted ? signal.reason : error;
    terminal = {
      status,
      reasonCode: failureCode(error, signal),
      reason: cause instanceof Error && cause.message ? cause.message : "Unknown failure",
      ...(evidence ? { evidence } : {}),
      ...(frozen ? { candidateIdentity: frozen.identity } : {}),
    };
    dispatch.failAction(status);
  }
  const cleanupErrors: string[] = [];
  try {
    await frozen?.remove();
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    cleanupErrors.push(`Candidate cleanup failed: ${reason}`);
  }
  try {
    await closeWorkspaceReview(input.workspace);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    cleanupErrors.push(`Workspace cleanup failed: ${reason}`);
  }
  let diff: ExecutionDiff;
  if (comparison) diff = { status: "available", text: comparison.diff };
  else if (snapshot) {
    try {
      diff = {
        status: "available",
        text: await collectFailureDiff(snapshot.root, snapshot.baseline),
      };
    } catch (error) {
      diff = {
        status: "unavailable",
        reason: error instanceof Error ? error.message : "unknown inspection failure",
      };
    }
  } else diff = { status: "unavailable", reason: "workspace snapshot unavailable" };
  const result = finalizeExecution({
    plan,
    authorization,
    workspaceRecord,
    terminal,
    diff,
    workspaceRoot: snapshot?.root ?? null,
    removeWorkspace: snapshot?.remove ?? null,
    ...(comparison ? { comparison } : {}),
    usage: budget.usage,
    observations,
    cleanupErrors,
  });
  dispatch.emit({
    kind: "terminal",
    id: "terminal",
    stage: "result",
    status: result.status,
    ...(result.reasonCode === null ? {} : { reason: lifecycleReason[result.reasonCode] }),
  });
  return result;
}
