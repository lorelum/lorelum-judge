import { withAttemptBoundary } from "@lorelum/judge-runtime";
import type { ExecutionLifecycleEvent } from "./execution.js";
import type { ExecutionBudget } from "./execution-budget.js";

type Action = Pick<ExecutionLifecycleEvent, "kind" | "id" | "path" | "commandIndex">;
type Status = ExecutionLifecycleEvent["status"];

function failure(signal: AbortSignal): "failed" | "timed_out" | "cancelled" {
  if (!signal.aborted) return "failed";
  return signal.reason?.name === "TimeoutError" ? "timed_out" : "cancelled";
}

/** The observer sees only lifecycle metadata, and has no role in authorization. */
export class ExecutionTrace {
  #sequence = 0;
  #active: { action: Action; started: boolean } | undefined;
  constructor(
    private readonly observe: (event: ExecutionLifecycleEvent) => void,
    private readonly budget: ExecutionBudget,
  ) {}
  readonly emit = (event: ExecutionLifecycleEvent): void => {
    try {
      const observe = this.observe;
      observe(event);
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
    this.#active = { action, started: false };
    this.emit({ ...action, stage: "proposed", status: "proposed" });
    this.budget.guard();
  }
  startAction(): void {
    const active = this.#active!;
    this.emit({ ...active.action, stage: "authorization", status: "allowed" });
    this.budget.guard();
    active.started = true;
    this.emit({ ...active.action, stage: "started", status: "started" });
    this.budget.guard();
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
      stage: active.started ? "result" : "authorization",
      status: active.started ? status : "denied",
    });
  }
  async model<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    const id = `model-${++this.#sequence}`;
    let started = false;
    try {
      this.emit({ kind: "model", id, stage: "proposed", status: "proposed" });
      this.budget.guard();
      signal.throwIfAborted();
      this.budget.charge("modelCalls", 1);
      this.emit({ kind: "model", id, stage: "authorization", status: "allowed" });
      this.budget.guard();
      signal.throwIfAborted();
      started = true;
      this.emit({ kind: "model", id, stage: "started", status: "started" });
      this.budget.guard();
      signal.throwIfAborted();
      const result = await withAttemptBoundary(call(), signal);
      this.budget.guard();
      signal.throwIfAborted();
      this.emit({ kind: "model", id, stage: "result", status: "completed" });
      return result;
    } catch (error) {
      const stopped = this.budget.signal.aborted ? this.budget.signal : signal;
      this.emit({
        kind: "model",
        id,
        stage: started ? "result" : "authorization",
        status: started ? failure(stopped) : "denied",
      });
      throw error;
    }
  }
}
