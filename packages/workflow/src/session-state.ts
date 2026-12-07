import { validateWorkflowDecision, type WorkflowDecision } from "@lorelum/judge-protocol";
import type { Draft, PlanningStatus, PlanReview } from "./planning-types.js";

export interface DraftState {
  readonly draft: Draft;
  readonly decision: WorkflowDecision | null | "stale";
}

const statusByAction = {
  confirm: "confirmed",
  revoke: "revoked",
  invalidate: "invalidated",
  resolve: "draft",
} as const;

export function statusOf({ decision }: DraftState): PlanningStatus {
  if (decision === "stale") return "invalidated";
  return decision ? statusByAction[decision.action] : "draft";
}

export function decide(
  draft: Draft,
  action: "confirm" | "revoke" | "invalidate",
  hostDecisionRef: string,
) {
  return validateWorkflowDecision({
    schema: "workflow-decision/v1",
    planId: draft.plan.id,
    revision: draft.plan.revision,
    planIdentity: draft.identity,
    action,
    hostDecisionRef,
  });
}

export function reviewOf(state: DraftState): PlanReview {
  const { draft, decision } = state;
  const status = statusOf(state);
  return {
    plan: structuredClone(draft.plan),
    identity: draft.identity,
    revision: draft.plan.revision,
    acceptanceProposed: !("acceptance" in draft.reviewedTask),
    status,
    decision: decision === "stale" ? null : structuredClone(decision),
    eligible: status === "confirmed",
    operationAuthorized: false,
  };
}
