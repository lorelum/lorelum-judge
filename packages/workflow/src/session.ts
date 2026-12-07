import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type Identity, identityOf } from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import { planRevision } from "./conflicts.js";
import { type PlanningInputs, validatePlanningInputs } from "./inputs.js";
import { callModel } from "./model.js";
import {
  type Draft,
  type GeneratePlanOptions,
  type PlanningResult,
  type PlanReview,
  stateError,
} from "./planning-types.js";
import { acceptProposal, buildRequest } from "./proposal.js";
import { type DraftState, decide, reviewOf, statusOf } from "./session-state.js";

interface DisclosureGrant {
  readonly model: ModelPort;
  readonly modelName: string | undefined;
  readonly identity: Identity;
}

export class PlanningSession {
  readonly #id: string;
  #inputs: PlanningInputs;
  #state: DraftState | null = null;
  #generation = 0;
  #disclosure: DisclosureGrant | undefined;
  readonly #invalidationListeners = new Set<() => void>();

  constructor(id: string, inputs: PlanningInputs) {
    if (!id.trim()) throw new Error("Plan id must not be empty");
    const checked = validatePlanningInputs(inputs);
    if (!checked.ok) throw new Error(`Invalid planning inputs: ${JSON.stringify(checked.issues)}`);
    this.#id = id;
    this.#inputs = checked.value;
  }

  /** The host grants disclosure to this port's default or to the exact named model. */
  grantModelDisclosure(model: ModelPort, modelName?: string): Identity {
    if (modelName !== undefined && (typeof modelName !== "string" || !modelName.trim())) {
      throw new Error("A named planning disclosure requires a nonempty model name");
    }
    const previous = this.#disclosure;
    if (previous && previous.model === model && previous.modelName === modelName)
      return previous.identity;
    const result = identityOf("workflow-planning-disclosure/v2", {
      inputs: this.#inputs,
      modelName: modelName ?? null,
      grantId: randomUUID(),
    });
    if (!result.ok) throw new Error("Cannot identify planning disclosure");
    this.#disclosure = { model, modelName, identity: result.identity };
    if (previous) this.#invalidateReview();
    return result.identity;
  }

  revokeModelDisclosure(): void {
    this.#invalidatePremises();
  }

  subscribeInvalidation(listener: () => void): () => void {
    this.#invalidationListeners.add(listener);
    return () => {
      this.#invalidationListeners.delete(listener);
    };
  }

  #notifyInvalidation(): void {
    for (const listener of [...this.#invalidationListeners]) {
      try {
        listener();
      } catch {
        /* A listener cannot prevent other listeners from dropping stale authority. */
      }
    }
  }

  #invalidatePremises(): void {
    this.#disclosure = undefined;
    this.#invalidateReview();
  }

  #invalidateReview(): number {
    const token = ++this.#generation;
    if (this.#state) this.#state = { ...this.#state, stale: true };
    this.#notifyInvalidation();
    return token;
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
    const token = this.#invalidateReview();
    if (token !== this.#generation)
      return stateError("Planning inputs or session state changed during invalidation");
    const {
      model,
      disclosureIdentity,
      resolution,
      instructions = "",
      signal,
      runId,
      config: requestedConfig,
    } = options;
    const grant = this.#disclosure;
    if (!grant || grant.model !== model || grant.identity !== disclosureIdentity)
      return stateError("Current planning source disclosure is not authorized");
    // Validate the same detached config that the port will receive.
    const config = requestedConfig === undefined ? undefined : { ...requestedConfig };
    if (
      config?.model !== grant.modelName ||
      (config !== undefined && grant.modelName === undefined)
    ) {
      return stateError("The requested model does not match the planning disclosure grant");
    }
    const inputs = this.#inputs;
    const draft = this.#state?.draft ?? null;
    if (signal.aborted) return stateError("Planning request was aborted");
    const revision = planRevision(draft, inputs, resolution, instructions);
    if (!revision.ok) return revision;
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    const request = buildRequest(this.#id, revision.value, inputs, {
      signal: requestSignal,
      runId,
      instructions,
      ...(config === undefined ? {} : { config }),
    });
    const beforeCall = this.#interruption(token, signal);
    if (beforeCall) return beforeCall;
    const unsubscribe = this.subscribeInvalidation(() => controller.abort());
    try {
      const response = await callModel(model, request);
      if (!response.ok) return response;
      const beforeRead = this.#interruption(token, signal);
      if (beforeRead) return beforeRead;
      const proposal = acceptProposal(response.value, this.#id, revision.value, inputs);
      if (!proposal.ok) return proposal;
      return this.#commit(token, signal, proposal.value);
    } finally {
      unsubscribe();
    }
  }

  #interruption(token: number, signal: AbortSignal): PlanningResult<never> | undefined {
    if (signal.aborted) return stateError("Planning request was aborted");
    if (token !== this.#generation)
      return stateError("Planning inputs or session state changed during generation");
    return undefined;
  }

  #commit(token: number, signal: AbortSignal, draft: Draft): PlanningResult<PlanReview> {
    const beforePublish = this.#interruption(token, signal);
    if (beforePublish) return beforePublish;
    return this.#publish({ draft, decision: null, stale: false });
  }

  #publish(state: DraftState): PlanningResult<PlanReview> {
    this.#state = state;
    if (state.decision?.action === "revoke" || state.decision?.action === "invalidate") {
      this.#notifyInvalidation();
    }
    return { ok: true, value: reviewOf(this.#state) };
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
    return this.#publish({ draft, decision: record.value, stale: false });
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
