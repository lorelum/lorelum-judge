import type { SandboxPort, SandboxRunResult } from "@lorelum/judge-runtime";
import type { ExecutionPermission, ExecutionUsage } from "./execution.js";
import { type SandboxDispatch, sandboxDispatch } from "./sandbox-dispatch.js";
import type { PlanningSession } from "./session.js";

export class DisclosureDenied extends Error {
  constructor() {
    super("Model disclosure denied");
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
    this.#unsubscribe = session.subscribeInvalidation(this.#abort);
    const untilExpiry = Math.max(0, permission.expiresAt - Date.now());
    this.#timer = setTimeout(
      untilExpiry >= permission.limits.totalTimeMs
        ? () => this.#timeout("Execution time limit exceeded")
        : this.#abort,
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
        this.#budgetFailure = new Error("Sandbox exceeded the approved output limit");
        throw this.#budgetFailure;
      }
      return result;
    };
  }
  readonly #abort = () =>
    this.#controller.abort(
      new DOMException("Permission revoked, expired, cancelled or plan changed", "AbortError"),
    );
  #timeout(message: string): void {
    this.#controller.abort(new DOMException(message, "TimeoutError"));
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
    if (
      this.#external.aborted ||
      Date.now() >= permission.expiresAt ||
      !this.#session.isEligible(permission.planIdentity, permission.planRevision)
    )
      this.#abort();
    this.signal.throwIfAborted();
    if (this.#budgetFailure) throw this.#budgetFailure;
  }
  get remainingOutput(): number {
    return this.#permission.limits.outputBytes - this.usage.outputBytes;
  }
  checkCommandBudget(maxOutputBytes: number): void {
    if (this.usage.commands >= this.#permission.limits.commands)
      throw new Error("commands budget exceeded");
    if (maxOutputBytes <= 0 || maxOutputBytes > this.remainingOutput)
      throw new Error("outputBytes budget exceeded");
  }
  checkCharge(key: "actions" | "modelCalls" | "outputBytes", amount: number): void {
    if (
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      this.usage[key] + amount > this.#permission.limits[key]
    ) {
      this.#budgetFailure = new Error(`${key} budget exceeded`);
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
