import type {
  Identity,
  ValidationIssue,
  WorkflowDecision,
  WorkflowPlan,
} from "@lorelum/judge-protocol";
import type { ModelGenerationConfig, ModelPort } from "@lorelum/judge-runtime";
import type { RevisionPlan } from "./conflicts.js";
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

export type ResolutionDecision = WorkflowDecision & {
  action: "resolve";
  conflictIds: NonNullable<WorkflowDecision["conflictIds"]>;
};
export type CurrentDecision = WorkflowDecision & {
  action: Exclude<WorkflowDecision["action"], "resolve">;
};

export interface Draft {
  readonly plan: WorkflowPlan;
  readonly identity: Identity;
  readonly reviewedTask: PlanningInputs["task"];
  readonly resolvedBy: ResolutionDecision | null;
  readonly withheldDescriptions: ReadonlySet<string>;
}

export interface PlanReview {
  readonly plan: WorkflowPlan;
  readonly identity: Identity;
  readonly revision: number;
  readonly acceptanceProposed: boolean;
  readonly status: PlanningStatus;
  readonly resolvedBy: ResolutionDecision | null;
  readonly decision: CurrentDecision | null;
  readonly eligible: boolean;
  readonly operationAuthorized: false;
}

/** Only context eligible for disclosure is included, not the host's full revision history. */
export type PlanningDisclosureRequest = PlanningInputs &
  RevisionPlan["context"] & {
    readonly id: string;
    readonly revision: number;
    readonly resolution?: Pick<ResolutionDecision, "planIdentity" | "conflictIds">;
    readonly instructions: string;
    readonly config: ModelGenerationConfig | null;
  };

export interface PlanningDisclosurePreview {
  readonly identity: Identity;
  readonly request: PlanningDisclosureRequest;
}

export interface GeneratePlanOptions {
  readonly model: ModelPort;
  readonly runId: string;
  readonly signal: AbortSignal;
  /** Current authorization of the exact preview, model port, and generation configuration. */
  readonly disclosureIdentity: Identity;
  readonly instructions?: string;
  readonly resolution?: WorkflowDecision;
  /** A configured model requires a grant naming that exact model. Omit for the port default. */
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
