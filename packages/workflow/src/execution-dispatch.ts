import { type ModelRequest, type ModelResponse, withAttemptBoundary } from "@lorelum/judge-runtime";
import type { ExecutionLifecycleEvent, ImplementationOptions } from "./execution.js";
import { DisclosureDenied, type ExecutionBudget } from "./execution-budget.js";

type Action = Pick<ExecutionLifecycleEvent, "kind" | "id" | "path" | "commandIndex">;
type Status = ExecutionLifecycleEvent["status"];

function failure(signal: AbortSignal): "failed" | "timed_out" | "cancelled" {
  if (!signal.aborted) return "failed";
  return signal.reason?.name === "TimeoutError" ? "timed_out" : "cancelled";
}

/** Dispatches to the approved recipient and meters side effects whether or not a host observes them. */
export class ExecutionDispatch {
  #sequence = 0;
  #active: { action: Action; allowed: boolean } | undefined;
  constructor(
    readonly budget: ExecutionBudget,
    private readonly options: Pick<
      ImplementationOptions,
      "model" | "authorizeModelCall" | "onEvent"
    >,
  ) {}
  readonly emit = (event: ExecutionLifecycleEvent): void => {
    try {
      const { onEvent } = this.options;
      onEvent?.(event);
    } catch {
      // Host UI errors cannot override runtime results.
    }
  };
  proposeAction(item: Record<string, unknown>): void {
    const kind =
      item.type === "read" || item.type === "write" || item.type === "command"
        ? item.type
        : "unknown";
    const action: Action = {
      kind,
      id: `action-${++this.#sequence}`,
      ...(typeof item.path === "string" ? { path: item.path } : {}),
      ...(typeof item.index === "number" && Number.isSafeInteger(item.index)
        ? { commandIndex: item.index }
        : {}),
    };
    this.#active = { action, allowed: false };
    this.emit({ ...action, stage: "proposed", status: "proposed" });
    this.budget.guard();
  }
  allowAction(): void {
    const active = this.#active!;
    active.allowed = true;
    this.emit({ ...active.action, stage: "authorization", status: "allowed" });
    this.budget.guard();
  }
  startAction(): void {
    this.emit({ ...this.#active!.action, stage: "started", status: "started" });
  }
  finishAction(status: Status): void {
    const active = this.#active!;
    this.#active = undefined;
    this.emit({ ...active.action, stage: "result", status });
    this.budget.guard();
  }
  failAction(status: Status): void {
    const active = this.#active;
    if (!active) return;
    this.#active = undefined;
    this.emit({
      ...active.action,
      stage: active.allowed ? "result" : "authorization",
      status: active.allowed ? status : "denied",
    });
  }
  #guardRequest(signal: AbortSignal): void {
    this.budget.guard();
    signal.throwIfAborted();
  }
  async model(request: ModelRequest): Promise<ModelResponse> {
    const { signal } = request;
    const id = `model-${++this.#sequence}`;
    let allowed = false;
    try {
      this.#guardRequest(signal);
      this.budget.checkCharge("modelCalls", 1);
      const decision = this.options.authorizeModelCall?.(id, request);
      this.emit({ kind: "model", id, stage: "proposed", status: "proposed" });
      const approved = decision === undefined || (await withAttemptBoundary(decision, signal));
      this.#guardRequest(signal);
      if (!approved) this.budget.denyModelCall();
      allowed = true;
      this.emit({ kind: "model", id, stage: "authorization", status: "allowed" });
      this.#guardRequest(signal);
      this.budget.charge("modelCalls", 1);
      let pending: Promise<ModelResponse>;
      try {
        pending = this.options.model.generate(request);
      } finally {
        // A started event observes dispatch, including a port that throws synchronously.
        this.emit({ kind: "model", id, stage: "started", status: "started" });
      }
      // Stop waiting on cancellation. Only Judge sets a timeout for a review attempt;
      // when it expires, Judge aborts this request without revoking the whole execution.
      const result = await withAttemptBoundary(pending, signal);
      this.#guardRequest(signal);
      this.emit({ kind: "model", id, stage: "result", status: "completed" });
      return result;
    } catch (error) {
      const stopped = this.budget.signal.aborted ? this.budget.signal : signal;
      if (!allowed && (!stopped.aborted || stopped.reason instanceof DisclosureDenied))
        this.emit({
          kind: "model",
          id,
          stage: "authorization",
          status: "denied",
          ...(stopped.reason instanceof DisclosureDenied ? { reason: "permission_denied" } : {}),
        });
      this.emit({ kind: "model", id, stage: "result", status: failure(stopped) });
      throw error;
    }
  }
}
