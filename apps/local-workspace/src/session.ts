import { createHash, randomUUID } from "node:crypto";
import { validateWorkflowSessionEvent, type WorkflowSessionEvent } from "@lorelum/judge-protocol";
import { ChatController } from "./chat-controller.js";
import type { Emit, HostModel, ResetReason } from "./controller-context.js";
import { ExecutionController } from "./execution-controller.js";
import { ModelSelectionController } from "./model-selection.js";
import { PlanningController } from "./planning-controller.js";
import { ReviewController } from "./review-controller.js";
import { ReviewTestController } from "./review-test.js";
import type { ReviewTrace } from "./review-trace.js";
import type { WorkspaceAction, WorkspaceCommand } from "./workspace-actions.js";
import {
  type ActionResult,
  WorkspaceRejection,
  type WorkspaceState,
} from "./workspace-contract.js";
import {
  checkedBearerKey,
  containsSecret,
  projectWorkspaceState,
  refuseCredentialDisclosure,
  secretMask,
} from "./workspace-projection.js";

const MAX_ACTION_HISTORY = 200;
type Prefix = WorkspaceAction extends `${infer P}.${string}` ? P : never;
type Handler<C = WorkspaceCommand> = {
  execute(command: C): void | ActionResult | Promise<void | ActionResult>;
};
type Routes = { [P in Prefix]: Handler<Extract<WorkspaceCommand, { action: `${P}.${string}` }>> };

/** Composes the domain owners. Only detached, credential-filtered views cross HTTP. */
export class SessionRouter {
  readonly #id = randomUUID();
  readonly #secrets = new Set<string>();
  readonly #listeners = new Set<(event: WorkflowSessionEvent) => void>();
  readonly #actions = new Map<
    string,
    { event: WorkflowSessionEvent; path?: string; commandIndex?: number }
  >();
  readonly #pendingWork = new Set<Promise<unknown>>();
  #sequence = 0;
  #closed = false;
  #resetting = false;
  readonly #chat: ChatController;
  readonly #review: ReviewController;
  readonly #reviewTest: ReviewTestController;
  readonly #planning: PlanningController;
  readonly #execution: ExecutionController;
  readonly #models: ModelSelectionController;
  readonly #routes: ReadonlyMap<string, Handler>;

  constructor(
    options: {
      readonly configuredModel?: HostModel;
      readonly githubToken?: string;
      readonly writeReviewTrace?: (trace: ReviewTrace) => void;
    } = {},
  ) {
    const githubToken = options.githubToken ? checkedBearerKey(options.githubToken) : undefined;
    if (options.githubToken && githubToken) this.#secrets.add(options.githubToken).add(githubToken);
    const emit: Emit = this.#emit.bind(this);
    this.#reviewTest = new ReviewTestController(emit);
    const safeText = (text: string) => secretMask(this.#secrets)(text);
    const refuseSecrets = (value: unknown) => {
      for (const key of this.#secrets)
        if (containsSecret(value, key))
          throw new WorkspaceRejection(
            "Credential disclosure refused",
            "credential_disclosure_refused",
          );
    };
    const requireModel = () => this.#models.requireModel();
    const configuredSelection = (id: string) => this.#models.requireConfiguredSelection(id);
    const turnId = (id?: string) => this.#turnId(id);
    this.#models = new ModelSelectionController(
      {
        secrets: this.#secrets,
        rememberCredential: (raw, normalized) => {
          this.#secrets.add(raw).add(normalized);
        },
        reset: () => this.#reset("modelChanged"),
        startReviewTest: (selected) => {
          if (
            this.#review.run ||
            this.#planning.run ||
            this.#execution.resources.running ||
            this.#chat.run
          )
            throw new WorkspaceRejection("Another background operation is running");
          this.#reviewTest.start(selected);
        },
        emit,
        rejected: (e, key) => this.#rejected(e, key),
      },
      options.configuredModel,
    );
    this.#chat = new ChatController({
      emit,
      requireModel,
      requireConfiguredSelection: configuredSelection,
      turnId,
      refuseSecrets,
      safeText,
    });
    this.#review = new ReviewController({
      emit,
      configuredSelection,
      turnId,
      backgroundBusy: () =>
        this.#reviewTest.running || this.#execution.resources.running || !!this.#planning.run,
      replacePlan: () => this.#reset("planReplaced"),
      refuseSecrets,
      githubToken,
      writeReviewTrace:
        options.writeReviewTrace &&
        ((trace) => {
          if (!this.safeReviewTrace(trace))
            throw new WorkspaceRejection("Credential disclosure refused");
          options.writeReviewTrace?.(trace);
        }),
      track: (work) => {
        void this.#track(work);
      },
    });
    this.#planning = new PlanningController({
      emit,
      requireModel,
      githubToken,
      refuseSecrets,
      workspaceIdentity: () => this.#execution.resources.workspace?.identity,
      selectedPathsForNewPlan: (paths, identity) =>
        this.#execution.resources.selectedPathsForNewPlan(paths, identity),
      selectedEvaluation: () => this.#review.selectedEvaluation?.report ?? null,
      selectedSuggestions: () => this.#review.selectedSuggestions,
      resetSession: (reason) => this.#reset(reason),
      invalidateChat: () => this.#chat.invalidate(),
      revokeExecutionProposal: (reason) => this.#execution.revokeProposal(reason),
    });
    this.#execution = new ExecutionController({
      emit,
      requirePlan: () => this.#planning.requirePlan(),
      requireModel,
      planningRunning: () => !!this.#planning.run,
      reviewRunning: () => !!this.#review.run,
      workspaceChanged: () => this.#reset("workspaceChanged"),
      guardModelRequest: (request) => refuseCredentialDisclosure(request, this.#secrets),
      actionId: (kind, id) => this.#actionId(kind, id),
    });
    const routes = {
      model: this.#models,
      chat: this.#chat,
      review: this.#review,
      evaluation: this.#review,
      suggestions: this.#review,
      planning: this.#planning,
      workspace: this.#execution,
      execution: this.#execution,
      report: this.#execution,
    } satisfies Routes;
    this.#routes = new Map<string, Handler>(Object.entries(routes));
  }
  #reset(reason: ResetReason) {
    this.#resetting = true;
    try {
      if (reason === "modelChanged" || reason === "closed") this.#reviewTest.reset();
      for (const owner of [this.#review, this.#chat, this.#execution, this.#planning])
        owner.reset(reason);
    } finally {
      this.#resetting = false;
    }
  }
  #turnId(id?: string): string {
    if (id === undefined) return randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || this.#chat.hasTurn(id) || this.#review.hasTurn(id))
      throw new WorkspaceRejection("Invalid or duplicate turn ID");
    return id;
  }
  #actionId(kind: string, internalId?: string): string {
    return createHash("sha256")
      .update(`${this.#id}\0${kind}\0${internalId ?? kind}`)
      .digest("hex");
  }
  #emit(
    kind: string,
    stage: string,
    status: string,
    internalId?: string,
    reason: WorkflowSessionEvent["reason"] = null,
    details?: { path?: string; commandIndex?: number },
  ): void {
    const actionKind: WorkflowSessionEvent["actionKind"] =
      kind === "read" ||
      kind === "write" ||
      kind === "command" ||
      kind === "model" ||
      kind === "check" ||
      kind === "review"
        ? kind
        : "unknown";
    const terminal = kind === "terminal";
    const projectedStatus =
      kind === "check" && stage === "result" && status === "completed"
        ? "passed"
        : status === "created"
          ? "completed"
          : status;
    const projectedStage = terminal
      ? "terminal"
      : (kind === "check" || kind === "review") &&
          stage === "result" &&
          (projectedStatus === "passed" ||
            projectedStatus === "failed" ||
            projectedStatus === "cancelled" ||
            projectedStatus === "timed_out" ||
            projectedStatus === "truncated" ||
            projectedStatus === "unavailable" ||
            projectedStatus === "unknown")
        ? "check"
        : stage;
    const event = {
      schema: "workflow-session-event/v1",
      sessionId: this.#id,
      sequence: this.#sequence + 1,
      stage: projectedStage,
      actionId: terminal ? null : this.#actionId(kind, internalId),
      actionKind: terminal ? null : actionKind,
      status: projectedStatus,
      reason,
    };
    const checked = validateWorkflowSessionEvent(event);
    if (!checked.ok) return;
    this.#sequence++;
    const id = checked.value.actionId;
    if (id !== null) {
      const previous = this.#actions.get(id);
      if (previous) this.#actions.delete(id);
      else if (this.#actions.size === MAX_ACTION_HISTORY)
        this.#actions.delete(this.#actions.keys().next().value!);
      this.#actions.set(id, { ...previous, ...details, event: checked.value });
    }
    for (const listener of this.#listeners) {
      try {
        listener(checked.value);
      } catch {
        /* observers cannot affect authority */
      }
    }
  }
  subscribe(listener: (event: WorkflowSessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  safeReviewTrace(trace: ReviewTrace | null): ReviewTrace | null {
    if (!trace) return null;
    for (const secret of this.#secrets) if (containsSecret(trace, secret, true)) return null;
    return trace;
  }
  /** Trusted host imports only. Neither operation is exposed as a browser command. */
  seedPublicPullSource(input: Parameters<ReviewController["seedPublicPullSource"]>[0]): void {
    if (this.#closed || this.#sequence !== 0)
      throw new WorkspaceRejection("Source preload requires a fresh session");
    this.#review.seedPublicPullSource(input);
  }
  restoreFailedEvaluation(input: Parameters<ReviewController["restoreFailedEvaluation"]>[0]): void {
    const selected = this.#models.current;
    if (this.#closed || this.#sequence !== 1 || selected?.mode !== "configured")
      throw new WorkspaceRejection("Restore requires a fresh configured session");
    this.#review.restoreFailedEvaluation(input, selected);
  }
  snapshot(): WorkspaceState {
    return this.#snapshot(this.#secrets);
  }
  #snapshot(secrets: ReadonlySet<string>): WorkspaceState {
    const execution = this.#execution.view();
    return projectWorkspaceState(
      {
        sessionId: this.#id,
        sequence: this.#sequence,
        model: this.#models.view(),
        reviewTest: this.#reviewTest.view(),
        ...this.#chat.view(),
        ...this.#review.view(),
        ...this.#planning.view(),
        ...execution,
        activeRuns: {
          chat: this.#chat.run,
          review: this.#review.run,
          planning: this.#planning.run,
        },
        execution: { ...execution.execution, actions: [...this.#actions.values()] },
      },
      secrets,
    );
  }
  execute(command: WorkspaceCommand): Promise<ActionResult> {
    if (this.#closed) return Promise.reject(new Error("Session is closed"));
    // A cancellation observer may submit another command while the other owners are still resetting.
    if (this.#resetting) return Promise.resolve().then(() => this.execute(command));
    return this.#track(this.#execute(command));
  }
  async #execute(command: WorkspaceCommand): Promise<ActionResult> {
    try {
      const prefix = command.action.slice(0, command.action.indexOf("."));
      const handler = this.#routes.get(prefix);
      if (!handler) throw new WorkspaceRejection("Unknown workspace command", "invalid_command");
      const result = await handler.execute(command);
      const cleanup = this.#execution.flush();
      if (cleanup) await cleanup;
      return result ?? { ok: true, state: this.snapshot() };
    } catch (error) {
      return this.#rejected(error);
    }
  }
  #rejected(error: unknown, candidateSecret = ""): ActionResult {
    const secrets = candidateSecret ? new Set(this.#secrets).add(candidateSecret) : this.#secrets;
    if (candidateSecret.trim()) secrets.add(candidateSecret.trim());
    const known = error instanceof WorkspaceRejection;
    return {
      ok: false,
      error: {
        kind: "rejected",
        code: known ? error.code : "unavailable",
        message: secretMask(secrets)(
          known
            ? error.message
            : "Action rejected: invalid input, unavailable prerequisite, or authorization mismatch",
        ),
      },
      state: this.#snapshot(secrets),
    };
  }
  #track<T>(work: Promise<T>): Promise<T> {
    this.#pendingWork.add(work);
    return work.finally(() => this.#pendingWork.delete(work));
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    this.#reset("closed");
    await Promise.allSettled(this.#pendingWork);
    await this.#execution.close();
  }
}
