import { type ValidationResult, validateWorkflowDecision } from "@lorelum/judge-protocol";
import type { CurrentDecision, Draft, PlanningStatus, PlanReview } from "./planning-types.js";

export interface DraftState {
  readonly draft: Draft;
  readonly decision: CurrentDecision | null;
  readonly stale: boolean;
}

const statusByAction = {
  confirm: "confirmed",
  revoke: "revoked",
  invalidate: "invalidated",
} as const;

export function statusOf({ decision, stale }: DraftState): PlanningStatus {
  if (stale) return "invalidated";
  return decision ? statusByAction[decision.action] : "draft";
}

export function decide(
  draft: Draft,
  action: CurrentDecision["action"],
  hostDecisionRef: string,
): ValidationResult<CurrentDecision> {
  const value: CurrentDecision = {
    schema: "workflow-decision/v1",
    planId: draft.plan.id,
    revision: draft.plan.revision,
    planIdentity: draft.identity,
    action,
    hostDecisionRef,
  };
  const checked = validateWorkflowDecision(value);
  return checked.ok ? { ok: true, value } : checked;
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
    resolvedBy: structuredClone(draft.resolvedBy),
    decision: structuredClone(decision),
    eligible: status === "confirmed",
    operationAuthorized: false,
  };
}
