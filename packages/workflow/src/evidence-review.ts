import {
  type EvaluateReviewGateInput,
  type ExecuteReviewInput,
  type ExecuteReviewResult,
  evaluateReviewGate,
  executeReview,
  type ReviewGateResult,
  type ReviewPorts,
} from "@lorelum/judge";
import {
  identityOf,
  type ValidationResult,
  validateWorkflowCheckSpec,
  type WorkflowCheckResult,
  type WorkflowCheckSpec,
  type WorkflowEvidence,
  type WorkflowExecution,
} from "@lorelum/judge-protocol";
import type { SandboxPort, SandboxRunResult } from "@lorelum/judge-runtime";

import { candidateMaterial, checkMaterial, type WorkflowCandidateFile } from "./evidence-view.js";
import { failureCode, type ImplementationReasonCode } from "./execution-failure.js";
import { type SandboxDispatch, sandboxDispatch } from "./sandbox-dispatch.js";

type ObservedCheck = WorkflowEvidence["checks"][number] & {
  readonly error?: string;
  readonly errorCode?: ImplementationReasonCode;
};
export type EvidenceAuthorizationStage =
  | "before_check"
  | "after_check"
  | "before_review"
  | "after_review";
export interface EvidenceLifecycleEvent {
  readonly kind: "check" | "review";
  readonly id: string;
  readonly stage: "proposed" | "authorization" | "started" | "result";
  readonly status:
    | "proposed"
    | "allowed"
    | "denied"
    | "started"
    | "completed"
    | "failed"
    | "cancelled"
    | "timed_out"
    | "truncated"
    | "unavailable"
    | "unknown";
}
export interface EvidenceReviewInput {
  /** An independently created, frozen candidate copy, never the implementer's working tree. */
  readonly root: string;
  readonly candidateIdentity: string;
  /** Host-collected from this exact frozen copy under read and disclosure authorization. */
  readonly candidateEvidence?: readonly WorkflowCandidateFile[];
  readonly checks: readonly WorkflowCheckSpec[];
  readonly sandbox: SandboxPort;
  readonly signal: AbortSignal;
  readonly onEvent?: (event: EvidenceLifecycleEvent) => void;
  /** Required when observing events. Revalidates authority without reserving budget. */
  readonly guard?: () => void;
  /** Must revalidate current authority and reserve applicable budget before side effects. Throws on denial. */
  readonly authorize: (
    stage: EvidenceAuthorizationStage,
    check?: WorkflowCheckSpec,
  ) => void | Promise<void>;
  readonly review: {
    readonly input: Omit<ExecuteReviewInput, "evidence" | "signal">;
    /** Model/checker ports must themselves enforce per-call authorization, disclosure and budgets. */
    readonly ports: ReviewPorts;
    /** Gate freshness is evaluated against host time after the review returns. */
    readonly gate?: Omit<
      EvaluateReviewGateInput,
      "execution" | "definition" | "instrument" | "now"
    >;
  };
}
export interface EvidenceReviewResult {
  readonly candidateIdentity: string;
  readonly candidateEvidenceAvailable: boolean;
  readonly checks: readonly ObservedCheck[];
  readonly review: ExecuteReviewResult | null;
  readonly gate: ValidationResult<ReviewGateResult> | null;
  readonly completeness: "complete" | "incomplete";
  readonly enforcement: "eligible" | "ineligible" | "unknown";
  readonly stopReason: string | null;
  readonly stopReasonCode: ImplementationReasonCode | null;
  readonly usage: { readonly commands: number; readonly outputBytes: number };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function unobserved(status: "unavailable" | "cancelled" | "not_started"): WorkflowCheckResult {
  return { status, exitCode: null, stdout: "", stderr: "" };
}

function observed(outcome: SandboxRunResult): WorkflowCheckResult {
  const { status, exitCode, stdout, stderr } = outcome;
  if (typeof stdout !== "string" || typeof stderr !== "string") {
    throw new Error("Invalid sandbox output");
  }
  if (status === "exited" && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255) {
    return { status: exitCode === 0 ? "passed" : "failed", exitCode, stdout, stderr };
  }
  if (
    (status === "cancelled" || status === "timed_out" || status === "truncated") &&
    exitCode === null
  ) {
    return { status, exitCode, stdout, stderr };
  }
  // Preserve any captured output for diagnostics when the adapter returns an invalid outcome.
  return { status: "unavailable", exitCode: null, stdout, stderr };
}

function snapshotCheck(check: WorkflowCheckSpec): WorkflowCheckSpec {
  if (
    !check ||
    typeof check !== "object" ||
    Reflect.ownKeys(check).some((key) => {
      const field = Object.getOwnPropertyDescriptor(check, key);
      return !field || !("value" in field);
    })
  ) {
    throw new Error("Invalid or unknown approved check fields");
  }
  const parsed = validateWorkflowCheckSpec(check);
  if (!parsed.ok) {
    throw new Error(`Invalid or unknown approved check fields: ${JSON.stringify(parsed.issues)}`);
  }
  const spec = parsed.value;
  if (spec.readPaths.length !== 1 || spec.readPaths[0] !== ".") {
    throw new Error("Independent sandbox checks require whole-candidate read access");
  }
  Object.freeze(spec.args);
  Object.freeze(spec.readPaths);
  return Object.freeze(spec);
}

function isCompleted({ result }: ObservedCheck): boolean {
  return result.status === "passed" || result.status === "failed";
}

/** Runs checks against a read-only sandbox mount. The caller owns and authenticates the snapshot. */
export function runEvidenceReview(input: EvidenceReviewInput): Promise<EvidenceReviewResult> {
  return runEvidenceReviewWithDispatch(input, sandboxDispatch(input.sandbox));
}

export async function runEvidenceReviewWithDispatch(
  input: Omit<EvidenceReviewInput, "sandbox">,
  dispatch: SandboxDispatch,
): Promise<EvidenceReviewResult> {
  const { onEvent, guard } = input;
  if (onEvent !== undefined && typeof guard !== "function") {
    throw new Error("Lifecycle observation requires a non-reserving authority guard");
  }
  function emit(
    kind: EvidenceLifecycleEvent["kind"],
    id: string,
    stage: EvidenceLifecycleEvent["stage"],
    status: EvidenceLifecycleEvent["status"],
  ): void {
    try {
      onEvent?.({ kind, id, stage, status });
    } catch {
      // Observers do not decide the outcome.
    }
  }
  function guardCurrent(): void {
    input.signal.throwIfAborted();
    guard?.();
    input.signal.throwIfAborted();
  }
  function revalidate(kind: EvidenceLifecycleEvent["kind"], id: string): void {
    try {
      guardCurrent();
    } catch (error) {
      if (!input.signal.aborted) emit(kind, id, "authorization", "denied");
      throw error;
    }
  }
  async function authorize(
    stage: EvidenceAuthorizationStage,
    kind: EvidenceLifecycleEvent["kind"],
    id: string,
    check?: WorkflowCheckSpec,
  ): Promise<void> {
    try {
      guardCurrent();
      await input.authorize(stage, check);
    } catch (error) {
      emit(kind, id, "authorization", "denied");
      throw error;
    }
    emit(kind, id, "authorization", "allowed");
  }
  // Revalidate authority to continue without changing the observed action's outcome.
  async function authorizeContinuation(
    stage: "after_check" | "after_review",
    check?: WorkflowCheckSpec,
  ): Promise<void> {
    guardCurrent();
    await input.authorize(stage, check);
    guardCurrent();
  }
  const candidateIdentity = input.candidateIdentity;
  const root = input.root;
  const checks = input.checks.map(snapshotCheck);
  const candidateEvidence = (input.candidateEvidence ?? []).map((file) =>
    candidateMaterial(candidateIdentity, file),
  );
  const results: ObservedCheck[] = [];
  let outputBytes = 0;
  let stop: { detail: string; code: ImplementationReasonCode } | null = null;
  function stopped(error: unknown, detail: string) {
    return {
      code: failureCode(error, input.signal),
      detail: input.signal.aborted ? "cancelled" : detail,
    };
  }
  let commands = 0;
  let review: ExecuteReviewResult | null = null;
  let gate: ValidationResult<ReviewGateResult> | null = null;
  for (const check of checks) {
    if (stop !== null || input.signal.aborted) {
      stop ??= stopped(undefined, "cancelled");
      results.push({ spec: check, result: unobserved("not_started") });
      continue;
    }
    emit("check", check.id, "proposed", "proposed");
    let allowed = false;
    let dispatched = false;
    try {
      await authorize("before_check", "check", check.id, check);
      allowed = true;
      guardCurrent();
      const outcome = await dispatch(
        {
          root,
          writablePaths: [],
          executable: check.executable,
          args: check.args,
          cwd: check.cwd,
          timeoutMs: check.timeoutMs,
          maxOutputBytes: check.maxOutputBytes,
          signal: input.signal,
        },
        () => {
          dispatched = true;
          commands++;
          emit("check", check.id, "started", "started");
        },
      );
      const result = observed(outcome);
      outputBytes +=
        Buffer.byteLength(result.stdout, "utf8") + Buffer.byteLength(result.stderr, "utf8");
      results.push({ spec: check, result });
    } catch (error) {
      if (!dispatched) {
        if (allowed && !input.signal.aborted) emit("check", check.id, "authorization", "denied");
        stop = stopped(error, `authorization or budget: ${message(error)}`);
        results.push({ spec: check, result: unobserved("not_started") });
        continue;
      }
      results.push({
        spec: check,
        result: unobserved(input.signal.aborted ? "cancelled" : "unavailable"),
        error: message(error),
        errorCode: failureCode(error, input.signal),
      });
    }
    const status = results[results.length - 1]!.result.status;
    emit(
      "check",
      check.id,
      "result",
      status === "passed" ? "completed" : status === "not_started" ? "unknown" : status,
    );
    try {
      await authorizeContinuation("after_check", check);
    } catch (error) {
      stop = stopped(error, `authorization or budget: ${message(error)}`);
    }
    if (status === "cancelled") stop ??= { detail: "cancelled", code: "cancelled_or_revoked" };
  }
  if (stop === null && !input.signal.aborted) {
    const reviewId = input.review.input.id ?? "review";
    let awaitingResult = false;
    emit("review", reviewId, "proposed", "proposed");
    try {
      await authorize("before_review", "review", reviewId);
      revalidate("review", reviewId);
      const evidence = [
        ...candidateEvidence,
        ...results.map((check) => checkMaterial(candidateIdentity, check)),
      ];
      awaitingResult = true;
      emit("review", reviewId, "started", "started");
      revalidate("review", reviewId);
      review = await executeReview(
        { ...input.review.input, evidence, signal: input.signal },
        input.review.ports,
      );
      await authorizeContinuation("after_review");
      if (review.ok && input.review.gate !== undefined) {
        gate = evaluateReviewGate({
          ...input.review.gate,
          now: new Date().toISOString(),
          execution: review.value.execution,
          definition: review.value.definition,
          instrument: review.value.instrument,
        });
      }
      awaitingResult = false;
      emit(
        "review",
        reviewId,
        "result",
        input.signal.aborted
          ? "cancelled"
          : !review.ok
            ? "failed"
            : review.value.completeness === "complete"
              ? "completed"
              : review.value.completeness === "failed" || review.value.completeness === "cancelled"
                ? review.value.completeness
                : "unknown",
      );
      guardCurrent();
    } catch (error) {
      if (awaitingResult) {
        emit("review", reviewId, "result", input.signal.aborted ? "cancelled" : "unavailable");
      }
      review = null;
      gate = null;
      stop = stopped(error, `authorization, budget, or review: ${message(error)}`);
    }
  } else if (input.signal.aborted) stop ??= stopped(undefined, "cancelled");
  const completeness = results.length > 0 && results.every(isCompleted) ? "complete" : "incomplete";
  const candidateEvidenceAvailable = candidateEvidence.length > 0;
  const enforcement =
    stop !== null ||
    completeness !== "complete" ||
    results.some(({ result }) => result.status !== "passed")
      ? "ineligible"
      : gate?.ok
        ? gate.value.enforcementEligibility &&
          gate.value.decision.qualityOutcome === "pass" &&
          candidateEvidenceAvailable &&
          results.every(({ spec }) => spec.version !== null && spec.environmentIdentity !== null)
          ? "eligible"
          : "ineligible"
        : "unknown";
  return {
    candidateIdentity,
    candidateEvidenceAvailable,
    checks: results,
    review,
    gate,
    completeness,
    enforcement,
    stopReason: stop?.detail ?? null,
    stopReasonCode: stop?.code ?? null,
    usage: { commands, outputBytes },
  };
}

interface EvidenceReportContext {
  readonly planIdentity: string;
  readonly planRevision: number;
  readonly workspaceIdentity: string;
  readonly diff: string | null;
  readonly changes: readonly string[] | null;
  readonly deleted: readonly string[] | null;
  readonly totalUsage: WorkflowExecution["usage"];
}

/** Detailed host diagnostics, including the underlying judge and gate results. */
export interface EvidenceDetailReport
  extends EvidenceReportContext,
    Omit<EvidenceReviewResult, "candidateEvidenceAvailable"> {
  readonly reviewIdentity: string | null;
  readonly gateIdentity: string | null;
  readonly quality: ReviewGateResult["decision"]["qualityOutcome"] | "unknown";
  readonly unknowns: readonly string[];
}

/** Compose a transparent report without promoting missing results into success. */
export function composeEvidenceReport(
  context: EvidenceReportContext,
  result: EvidenceReviewResult,
): EvidenceDetailReport {
  const reviewIdentity = result.review?.ok
    ? identityOf("workflow-review/v1", result.review.value)
    : null;
  const gateIdentity = result.gate?.ok
    ? identityOf("workflow-review-gate/v1", result.gate.value)
    : null;
  return {
    ...context,
    candidateIdentity: result.candidateIdentity,
    checks: result.checks,
    review: result.review,
    gate: result.gate,
    reviewIdentity: reviewIdentity?.ok ? reviewIdentity.identity : null,
    gateIdentity: gateIdentity?.ok ? gateIdentity.identity : null,
    quality: result.gate?.ok ? result.gate.value.decision.qualityOutcome : "unknown",
    completeness: result.completeness,
    enforcement: result.enforcement,
    usage: result.usage,
    stopReason: result.stopReason,
    stopReasonCode: result.stopReasonCode,
    unknowns: [
      ...(result.candidateEvidenceAvailable ? [] : ["candidate code evidence unavailable"]),
      ...result.checks
        .filter(({ spec }) => spec.version === null || spec.environmentIdentity === null)
        .map(({ spec }) => `check ${spec.id}: version or environment identity unavailable`),
      ...result.checks
        .filter((check) => !isCompleted(check))
        .map(
          ({ spec, result, errorCode }) =>
            `check ${spec.id}: ${result.status}${errorCode ? `: ${errorCode}` : ""}`,
        ),
      ...(result.review === null || !result.review.ok ? ["review unavailable"] : []),
      ...(result.gate === null || !result.gate.ok ? ["gate unavailable"] : []),
      ...(result.stopReasonCode === null ? [] : [result.stopReasonCode]),
    ],
  };
}
