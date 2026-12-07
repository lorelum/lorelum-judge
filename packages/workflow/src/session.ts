import { isDeepStrictEqual } from "node:util";
import type { Identity, WorkflowDecision } from "@lorelum/judge-protocol";
import type { ModelPort, ModelRequest, ModelResponse } from "@lorelum/judge-runtime";
import { planRevision } from "./conflicts.js";
import { type PlanningInputs, validatePlanningInputs } from "./inputs.js";
import {
  type Draft,
  type GeneratePlanOptions,
  type PlanningResult,
  type PlanReview,
  stateError,
} from "./planning-types.js";
import { acceptProposal, buildRequest } from "./proposal.js";
import { type DraftState, decide, reviewOf, statusOf } from "./session-state.js";

async function callModel(
  model: ModelPort,
  request: ModelRequest,
): Promise<PlanningResult<ModelResponse>> {
  try {
    return { ok: true, value: await model.generate(request) };
  } catch (error) {
    return { ok: false, error: { kind: "model", error } };
  }
}

export class PlanningSession {
  readonly #id: string;
  #inputs: PlanningInputs;
  #state: DraftState | null = null;
  #generation = 0;

  constructor(id: string, inputs: PlanningInputs) {
    if (!id.trim()) throw new Error("Plan id must not be empty");
    const checked = validatePlanningInputs(inputs);
    if (!checked.ok) throw new Error(`Invalid planning inputs: ${JSON.stringify(checked.issues)}`);
    this.#id = id;
    this.#inputs = checked.value;
  }

  #invalidatePremises(): number {
    if (this.#state) this.#state = { draft: this.#state.draft, decision: "stale" };
    return ++this.#generation;
  }

  updateInputs(inputs: PlanningInputs): PlanningResult<null> {
    const checked = validatePlanningInputs(inputs);
    if (!checked.ok) {
      this.#invalidatePremises();
      return { ok: false, error: { kind: "input", issues: checked.issues } };
    }
    if (!isDeepStrictEqual(this.#inputs, checked.value)) {
      this.#inputs = checked.value;
      this.#invalidatePremises();
    }
    return { ok: true, value: null };
  }

  async generate(options: GeneratePlanOptions): Promise<PlanningResult<PlanReview>> {
    const token = this.#invalidatePremises();
    const inputs = this.#inputs;
    const draft = this.#state?.draft ?? null;
    if (options.signal.aborted) return stateError("Planning request was aborted");
    const revision = planRevision(draft, inputs, options.resolution, options.instructions ?? "");
    if (!revision.ok) return revision;
    const request = buildRequest(this.#id, revision.value, inputs, draft, options);
    const response = await callModel(options.model, request);
    if (!response.ok) return response;
    const proposal = acceptProposal(response.value, this.#id, revision.value, inputs);
    if (!proposal.ok) return proposal;
    return this.#commit(token, options.signal, proposal.value, revision.value.decision);
  }

  #commit(
    token: number,
    signal: AbortSignal,
    draft: Draft,
    decision: WorkflowDecision | null,
  ): PlanningResult<PlanReview> {
    if (signal.aborted) return stateError("Planning request was aborted");
    if (token !== this.#generation)
      return stateError("Planning inputs or session state changed during generation");
    return this.#publish({ draft, decision });
  }

  #publish(state: DraftState): PlanningResult<PlanReview> {
    this.#state = state;
    return { ok: true, value: reviewOf(state) };
  }

  confirm(
    identity: Identity,
    revision: number,
    hostDecisionRef: string,
  ): PlanningResult<PlanReview> {
    const state = this.#state;
    if (!state || statusOf(state) !== "draft")
      return stateError("Only a current draft can be confirmed");
    const { draft } = state;
    if (identity !== draft.identity || revision !== draft.plan.revision)
      return stateError("Plan identity or revision does not match");
    if (draft.plan.conflicts.length)
      return stateError("Unresolved conflicts require a user decision before confirmation");
    return this.#record(draft, "confirm", hostDecisionRef);
  }

  revoke(hostDecisionRef: string): PlanningResult<PlanReview> {
    const state = this.#state;
    if (!state || statusOf(state) !== "confirmed")
      return stateError("No current confirmation to revoke");
    return this.#record(state.draft, "revoke", hostDecisionRef);
  }

  invalidate(hostDecisionRef: string): PlanningResult<PlanReview> {
    if (!this.#state) return stateError("No plan to invalidate");
    return this.#record(this.#state.draft, "invalidate", hostDecisionRef);
  }

  #record(
    draft: Draft,
    action: "confirm" | "revoke" | "invalidate",
    hostDecisionRef: string,
  ): PlanningResult<PlanReview> {
    const record = decide(draft, action, hostDecisionRef);
    if (!record.ok) return { ok: false, error: { kind: "input", issues: record.issues } };
    this.#generation++;
    return this.#publish({ draft, decision: record.value });
  }

  review(): PlanReview | null {
    return this.#state ? reviewOf(this.#state) : null;
  }

  isEligible(identity: Identity, revision: number): boolean {
    const state = this.#state;
    return (
      !!state &&
      statusOf(state) === "confirmed" &&
      state.draft.identity === identity &&
      state.draft.plan.revision === revision
    );
  }
}
