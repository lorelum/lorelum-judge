import { readFile } from "node:fs/promises";
import type { ProgramChecker, ReviewPorts } from "@lorelum/judge";
import {
  byteIdentity,
  type WorkflowAuthorization,
  type WorkflowPlan,
} from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import { type EvidenceReviewResult, runEvidenceReview } from "./evidence-review.js";
import type { WorkflowCandidateFile } from "./evidence-view.js";
import type {
  ExecutionDiff,
  ExecutionObservation,
  ExecutionPermission,
  ImplementationOptions,
  ImplementationResult,
  VerificationConfiguration,
} from "./execution.js";
import { runActions } from "./execution-actions.js";
import { ExecutionBudget } from "./execution-budget.js";
import { type ExecutionTerminal, finalizeExecution } from "./execution-finalizer.js";
import { checkedPath } from "./execution-paths.js";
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
  | (ReviewData & { readonly kind: "llm"; readonly model: ModelPort })
  | (ReviewData & { readonly kind: "program"; readonly checker: ProgramChecker });

type IndependentReview = Exclude<ApprovedReview, { kind: "none" }>;

function guardedPorts(review: IndependentReview, budget: ExecutionBudget): ReviewPorts {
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
        budget.guard();
        budget.charge("modelCalls", 1);
        // executeReview owns the attempt boundary, including timeout and cancellation.
        const response = await review.model.generate(request);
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
  permission: ExecutionPermission,
  review: IndependentReview,
  budget: ExecutionBudget,
): Promise<EvidenceReviewResult> {
  const candidateEvidence: WorkflowCandidateFile[] = [];
  if (permission.disclosures.includes("file-content")) {
    for (const file of frozen.files) {
      if (!permission.readPaths.includes(file.path)) continue;
      budget.guard();
      const data = await readFile(await checkedPath(frozen.root, file.path, false));
      budget.guard();
      if (byteIdentity(data) !== file.identity) throw new Error("Frozen candidate changed");
      candidateEvidence.push({
        path: file.path,
        identity: file.identity,
        content: new TextDecoder("utf-8", { fatal: true }).decode(data),
      });
    }
  }
  return runEvidenceReview({
    root: frozen.root,
    candidateIdentity: frozen.identity,
    candidateEvidence,
    checks: review.checks,
    signal: budget.signal,
    sandbox: budget.sandbox,
    authorize(stage, check) {
      budget.guard();
      // Static command identity, scope and timeout were validated together in the
      // approved permission record. Only the remaining shared budget can change.
      if (stage === "before_check") {
        if (!check) throw new Error("Approved check required");
        budget.checkCommandBudget(check.maxOutputBytes);
      }
    },
    review: {
      input: review.input,
      ports: guardedPorts(review, budget),
      ...(review.gate === undefined ? {} : { gate: review.gate }),
    },
  });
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
  const budget = new ExecutionBudget(
    permission,
    input.session,
    input.controller,
    options.signal,
    options.sandbox,
  );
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
        throw new Error("Plan disclosure not authorized");
      if (review.kind !== "none") {
        if (
          !permission.disclosures.includes("review") ||
          !permission.disclosures.includes("command-output")
        )
          throw new Error("Review configuration or disclosure not authorized");
        // Permission validation already established unique check IDs and proposal
        // construction established membership. The execution must cover them all.
        if (review.checks.length !== plan.checks.length)
          throw new Error("Verification checks do not match the confirmed plan");
      }
      snapshot = await createWorkspaceSnapshot(input.workspace, budget.guard, budget.signal);
      await runActions(snapshot.root, plan, permission, options, budget, observations);
      budget.guard();
      if (review.kind === "none") throw new Error("Independent verification was not authorized");
      frozen = await freezeCandidate(snapshot.root, budget.guard);
      evidence = await verify(frozen, permission, review, budget);
      budget.guard();
      comparison = await compareCandidate(snapshot.baseline, frozen, budget.guard);
    } finally {
      budget.finish();
    }
    terminal =
      evidence.stopReason === null
        ? { status: "completed", reason: "Independent review completed", evidence }
        : { status: "failed", reason: evidence.stopReason, evidence };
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
      reason: cause instanceof Error && cause.message ? cause.message : "Unknown failure",
      ...(evidence ? { evidence } : {}),
      ...(frozen ? { candidateIdentity: frozen.identity } : {}),
    };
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
  return finalizeExecution({
    plan,
    authorization,
    workspaceRecord,
    terminal,
    diff,
    workspaceRoot: snapshot?.root ?? null,
    ...(comparison ? { comparison } : {}),
    usage: budget.usage,
    observations,
    cleanupErrors,
  });
}
