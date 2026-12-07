import type {
  Identity,
  ValidationIssue,
  WorkflowDecision,
  WorkflowPlan,
} from "@lorelum/judge-protocol";
import type { ModelGenerationConfig, ModelPort } from "@lorelum/judge-runtime";
import type { PlanningInputs } from "./inputs.js";

export type PlanningStatus = "empty" | "draft" | "confirmed" | "revoked" | "invalidated";
export type PlanningError =
  | { readonly kind: "input"; readonly issues: readonly ValidationIssue[] }
  | { readonly kind: "model"; readonly error: unknown }
  | {
      readonly kind: "response";
      readonly message: string;
      readonly issues?: readonly ValidationIssue[];
    }
  | { readonly kind: "state"; readonly message: string };
export type PlanningResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: PlanningError };

export interface Draft {
  readonly plan: WorkflowPlan;
  readonly identity: Identity;
  readonly reviewedTask: PlanningInputs["task"];
}

export interface PlanReview {
  readonly plan: WorkflowPlan;
  readonly identity: Identity;
  readonly revision: number;
  readonly acceptanceProposed: boolean;
  readonly status: PlanningStatus;
  /** The latest host decision. A resolve decision targets the reviewed parent revision. */
  readonly decision: WorkflowDecision | null;
  readonly eligible: boolean;
  readonly operationAuthorized: false;
}

export interface GeneratePlanOptions {
  readonly model: ModelPort;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly instructions?: string;
  readonly resolution?: WorkflowDecision;
  readonly config?: ModelGenerationConfig;
}

export function stateError(message: string): PlanningResult<never> {
  return { ok: false, error: { kind: "state", message } };
}

export function inputError(path: string, message: string): PlanningResult<never> {
  return { ok: false, error: { kind: "input", issues: [{ path, code: "schema", message }] } };
}

export function responseError(
  message: string,
  issues?: readonly ValidationIssue[],
): PlanningResult<never> {
  return { ok: false, error: { kind: "response", message, ...(issues ? { issues } : {}) } };
}
