import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Identity,
  identityOf,
  snapshot,
  snapshotResult,
  type WorkflowDecision,
} from "@lorelum/judge-protocol";
import {
  type ModelGenerationConfig,
  type ModelPort,
  validateGenerationConfig,
} from "@lorelum/judge-runtime";
import { planRevision, type RevisionPlan } from "./conflicts.js";
import { type PlanningInputs, validatePlanningInputs } from "./inputs.js";
import { callModel } from "./model.js";
import {
  type Draft,
  type GeneratePlanOptions,
  type PlanningDisclosurePreview,
  type PlanningResult,
  type PlanReview,
  stateError,
} from "./planning-types.js";
import { acceptProposal, disclosureRequest, planningModelMessages } from "./proposal.js";
import { type DraftState, decide, reviewOf, statusOf } from "./session-state.js";

interface Disclosure extends PlanningDisclosurePreview {
  readonly model: ModelPort;
  readonly revisionPlan: RevisionPlan;
}

export class PlanningSession {
  /** Identifies this instance, independently of the caller-supplied plan id or a draft. */
  readonly sessionIdentity = randomUUID();
  readonly #id: string;
  #inputs: PlanningInputs;
  #state: DraftState | null = null;
  #generation = 0;
  #pending: Disclosure | undefined;
  #disclosure: Disclosure | undefined;
  #consumed = false;
  readonly #invalidationListeners = new Set<() => void>();

  constructor(id: string, inputs: PlanningInputs) {
    if (!id.trim()) throw new Error("Plan id must not be empty");
    const checked = validatePlanningInputs(inputs);
    if (!checked.ok) throw new Error(`Invalid planning inputs: ${JSON.stringify(checked.issues)}`);
    this.#id = id;
    this.#inputs = checked.value;
  }

  /** Host presents this detached request, its messages and its recipient before seeking consent. */
  previewModelDisclosure(
    model: ModelPort,
    instructions = "",
    config?: ModelGenerationConfig,
    resolution?: WorkflowDecision,
  ): PlanningDisclosurePreview {
    const generation = this.#generation;
    const inputs = this.#inputs;
    const draft = this.#state?.draft ?? null;
    if (typeof instructions !== "string") throw new Error("Expected planning instructions as text");
    let settings: ModelGenerationConfig | null = null;
    if (config !== undefined) {
      const checked = validateGenerationConfig(snapshot(config));
      if (!checked.ok || !checked.value.model.trim())
        throw new Error(
          "A configured planning disclosure requires valid settings and a named model",
        );
      settings = Object.freeze(checked.value);
    }
    const revision = planRevision(draft, inputs, resolution, instructions);
    if (!revision.ok) {
      throw new Error("Cannot preview planning revision", { cause: revision.error });
    }
    const request = disclosureRequest(this.#id, revision.value, inputs, instructions, settings);
    const result = identityOf("workflow-planning-disclosure/v3", {
      grantId: randomUUID(),
      messages: planningModelMessages(request),
      config: settings,
    });
    if (!result.ok) throw new Error("Cannot identify planning disclosure");
    if (generation !== this.#generation)
      throw new Error("Planning state changed during disclosure preview");
    const preview = { identity: result.identity, request };
    this.#pending = { ...preview, model, revisionPlan: revision.value };
    return structuredClone(preview);
  }

  /** Trusted host action after the user approves the exact displayed preview and recipient. */
  authorizeModelDisclosure(model: ModelPort, identity: Identity): PlanningResult<Identity> {
    const pending = this.#pending;
    if (!pending || pending.model !== model || pending.identity !== identity)
      return stateError("Planning disclosure preview is stale or does not match the recipient");
    this.#pending = undefined;
    const previous = this.#disclosure;
    if (
      previous &&
      (previous.model !== model ||
        !isDeepStrictEqual(previous.request.config, pending.request.config))
    ) {
      this.#disclosure = undefined;
      const generation = this.#invalidateReview();
      if (generation !== this.#generation || this.#pending || this.#disclosure)
        return stateError("Planning state changed during disclosure authorization");
    }
    this.#disclosure = pending;
    this.#consumed = false;
    return { ok: true, value: identity };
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
    this.#pending = undefined;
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
    if (!grant || this.#consumed || grant.model !== model || grant.identity !== disclosureIdentity)
      return stateError("Current planning request disclosure is not authorized");
    const reviewed = grant.request;
    const selection = snapshotResult({ config: requestedConfig, resolution });
    if (!selection.ok) return { ok: false, error: { kind: "input", issues: selection.issues } };
    if (
      instructions !== reviewed.instructions ||
      !isDeepStrictEqual(selection.value, {
        config: reviewed.config ?? undefined,
        resolution: grant.revisionPlan.resolvedBy ?? undefined,
      })
    ) {
      return stateError(
        "Planning instructions, resolution or model configuration do not match the preview",
      );
    }
    const controller = new AbortController();
    const request = {
      runId,
      stepIndex: 0,
      signal: AbortSignal.any([signal, controller.signal]),
      tools: [],
      ...(reviewed.config === null ? {} : { config: reviewed.config }),
      messages: planningModelMessages(reviewed),
    };
    const beforeCall = this.#interruption(token, signal);
    if (beforeCall) return beforeCall;
    if (this.#disclosure !== grant || this.#consumed)
      return stateError("Planning disclosure changed before generation");
    this.#consumed = true;
    const unsubscribe = this.subscribeInvalidation(() => controller.abort());
    try {
      const response = await callModel(model, request);
      if (!response.ok) return response;
      const beforeRead = this.#interruption(token, signal);
      if (beforeRead) return beforeRead;
      const proposal = acceptProposal(response.value, this.#id, grant.revisionPlan, reviewed);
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
    this.#generation++;
    this.#pending = undefined;
    this.#consumed = true;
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
