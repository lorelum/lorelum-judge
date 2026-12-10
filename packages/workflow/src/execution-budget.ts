import type { SandboxPort, SandboxRunResult } from "@lorelum/judge-runtime";
import type { ExecutionPermission, ExecutionUsage } from "./execution.js";
import { ExecutionFailure } from "./execution-failure.js";
import { type SandboxDispatch, sandboxDispatch } from "./sandbox-dispatch.js";
import type { PlanningSession } from "./session.js";

export class DisclosureDenied extends ExecutionFailure {
  constructor() {
    super("authorization_denied", "Model disclosure denied");
  }
}

/** Per-run authority and metering shared by implementation actions and independent review. */
export class ExecutionBudget {
  readonly usage: ExecutionUsage = {
    totalTimeMs: 0,
    commandTimeMs: 0,
    modelCalls: 0,
    actions: 0,
    commands: 0,
    outputBytes: 0,
  };
  readonly #startedAt = performance.now();
  readonly signal: AbortSignal;
  readonly runCommand: SandboxDispatch;
  readonly #permission: ExecutionPermission;
  readonly #session: PlanningSession;
  readonly #controller: AbortController;
  readonly #external: AbortSignal;
  readonly #unsubscribe: () => void;
  readonly #timer: ReturnType<typeof setTimeout>;
  #budgetFailure: Error | undefined;

  constructor(
    permission: ExecutionPermission,
    session: PlanningSession,
    controller: AbortController,
    external: AbortSignal,
    sandbox: SandboxPort,
  ) {
    this.#permission = permission;
    this.#session = session;
    this.#controller = controller;
    this.#external = external;
    this.signal = controller.signal;
    external.addEventListener("abort", this.#abort, { once: true });
    this.#unsubscribe = session.subscribeInvalidation(this.#planChanged);
    const untilExpiry = Math.max(0, permission.expiresAt - Date.now());
    this.#timer = setTimeout(
      untilExpiry >= permission.limits.totalTimeMs
        ? () => this.#timeout("Execution time limit exceeded")
        : this.#expire,
      Math.min(permission.limits.totalTimeMs, untilExpiry),
    );
    const dispatch = sandboxDispatch(sandbox);
    this.runCommand = async (request, onDispatched) => {
      this.guard();
      request.signal.throwIfAborted();
      const { maxOutputBytes } = request;
      this.checkCommandBudget(maxOutputBytes);
      const started = performance.now();
      let result: SandboxRunResult;
      try {
        result = await dispatch(request, () => {
          this.usage.commands++;
          onDispatched?.();
        });
      } finally {
        this.usage.commandTimeMs += Math.ceil(performance.now() - started);
      }
      if (result.status === "timed_out") this.#timeout("Command timed out");
      else if (result.status === "cancelled") this.#abort();
      // Account for output even when the command and cancellation settle together.
      // The caller records that result before its next authorization check.
      const outputBytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
      this.charge("outputBytes", outputBytes);
      if (outputBytes > maxOutputBytes) {
        this.#budgetFailure = new ExecutionFailure(
          "budget_or_timeout",
          "Sandbox exceeded the approved output limit",
        );
        throw this.#budgetFailure;
      }
      return result;
    };
  }
  readonly #abort = () => this.#controller.abort();
  readonly #expire = () =>
    this.#controller.abort(new ExecutionFailure("expired", "Permission expired"));
  readonly #planChanged = () =>
    this.#controller.abort(new ExecutionFailure("precondition_changed", "Authorized plan changed"));
  #timeout(message: string): void {
    const reason = new ExecutionFailure("budget_or_timeout", message);
    reason.name = "TimeoutError";
    this.#controller.abort(reason);
  }
  denyModelCall(): never {
    const reason = new DisclosureDenied();
    this.#controller.abort(reason);
    throw reason;
  }
  readonly guard = (): void => this.#check(performance.now() - this.#startedAt);
  #check(elapsed: number): void {
    const permission = this.#permission;
    if (elapsed >= permission.limits.totalTimeMs) this.#timeout("Execution time limit exceeded");
    if (this.#external.aborted) this.#abort();
    if (Date.now() >= permission.expiresAt) this.#expire();
    if (!this.#session.isEligible(permission.planIdentity, permission.planRevision))
      this.#planChanged();
    this.signal.throwIfAborted();
    if (this.#budgetFailure) throw this.#budgetFailure;
  }
  get remainingOutput(): number {
    return this.#permission.limits.outputBytes - this.usage.outputBytes;
  }
  checkCommandBudget(maxOutputBytes: number): void {
    if (this.usage.commands >= this.#permission.limits.commands)
      throw new ExecutionFailure("budget_or_timeout", "commands budget exceeded");
    if (maxOutputBytes <= 0 || maxOutputBytes > this.remainingOutput)
      throw new ExecutionFailure("budget_or_timeout", "outputBytes budget exceeded");
  }
  checkCharge(key: "actions" | "modelCalls" | "outputBytes", amount: number): void {
    if (
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      this.usage[key] + amount > this.#permission.limits[key]
    ) {
      this.#budgetFailure = new ExecutionFailure("budget_or_timeout", `${key} budget exceeded`);
      throw this.#budgetFailure;
    }
  }
  charge(key: "actions" | "modelCalls" | "outputBytes", amount: number): void {
    this.checkCharge(key, amount);
    this.usage[key] += amount;
  }
  finish(): void {
    const elapsed = performance.now() - this.#startedAt;
    this.usage.totalTimeMs = Math.ceil(elapsed);
    clearTimeout(this.#timer);
    this.#unsubscribe();
    this.#external.removeEventListener("abort", this.#abort);
    this.#check(elapsed);
  }
}
