import { randomUUID } from "node:crypto";
import { isModelPortError, type ModelPort, type ModelRequest } from "@lorelum/judge-runtime";
import { ProviderTransportError, ProviderUpstreamError } from "@lorelum/provider-openai-compatible";
import { observeModelHttp } from "./model.js";
import { responseIssues } from "./model-failure.js";
import {
  MAX_REVIEW_TRACE_CALLS,
  type ReviewTrace,
  type ReviewTraceCall,
  sanitizeReviewTrace,
} from "./review-trace.js";
import {
  type AnalysisResult,
  type ReviewOperation,
  type ReviewProgress,
  WorkspaceRejection,
} from "./workspace-contract.js";

const modelFailureCodes: Record<string, true> = {
  unsupported_config: true,
  invalid_endpoint: true,
  http_error: true,
  upstream_error: true,
  timeout: true,
  cancelled: true,
  network_error: true,
  empty_response: true,
  invalid_response: true,
};
const reviewFailureCodes: Record<string, true> = {
  github_pr_unavailable: true,
  sources_failed: true,
  source_changed: true,
  source_identity_conflict: true,
  preparation_failed: true,
  evaluation_failed: true,
  unsupported_requirement: true,
  review_failed: true,
  truncated_response: true,
  unsupported_response_kind: true,
  malformed_json: true,
  duplicate_key: true,
  invalid_input: true,
  invalid_output: true,
  invalid_wrapper: true,
  invalid_shape: true,
  no_valid_verdict: true,
  model_failed: true,
  prompt_invalid: true,
  missing_evidence: true,
  incomplete_material: true,
  version_mismatch: true,
  invisible_location: true,
  uncovered: true,
  missing_follow_up: true,
  unknown_follow_up: true,
  schema: true,
  report_mismatch: true,
  anchor_mismatch: true,
  duplicate_criterion: true,
  duplicate_primary_evidence: true,
  criterion_mismatch: true,
  verdict_not_allowed: true,
  verdict_without_evidence: true,
  evidence_not_declared: true,
  duplicate_evidence: true,
  invalid_criterion: true,
  missing_verdict: true,
  duplicate_verdict: true,
  unknown_criterion: true,
  identity_mismatch: true,
  evidence_item_invalid: true,
  duplicate_evidence_item: true,
  evidence_not_in_bundle: true,
  verdict_unsupported: true,
  invalid_applicability: true,
  not_applicable: true,
  invalid_entry: true,
};
function knownReviewCode(code?: string): string | undefined {
  return code && (Object.hasOwn(reviewFailureCodes, code) || Object.hasOwn(modelFailureCodes, code))
    ? code
    : undefined;
}

// A validator can report a path derived from an untrusted object key. Admit only
// protocol field names and bounded array indices; never copy an arbitrary path or message.
const reviewFieldPath =
  /^\$(?:\.(?:schema|result|summary|problems|pending|followUps|verdicts|id|text|criterionId|criterionIds|problemIds|evidenceIds|verdict|rationale|title|severity|condition|impact|locations|attribution|itemId|startLine|endLine|question|reason|reference|outcome|execution|attempts|rawResult|suggestions|omissions)|\[(?:0|[1-9]\d{0,5})\]){0,12}$/;
type ValidationDiagnostic = { failureCode: string; validationPath: string };
function validationDiagnostic(
  issues?: readonly { code: string; path?: string; message: string }[] | null,
) {
  let root: ValidationDiagnostic | undefined;
  for (const issue of issues ?? []) {
    if (
      !Object.hasOwn(reviewFailureCodes, issue.code) ||
      !issue.path ||
      !reviewFieldPath.test(issue.path)
    )
      continue;
    // AJV reports a missing required field on its parent.
    let path = issue.path;
    if (issue.code === "schema") {
      const field = /^required: must have required property '([A-Za-z]+)'$/.exec(
        issue.message,
      )?.[1];
      if (field && reviewFieldPath.test(`${path}.${field}`)) path += `.${field}`;
    }
    const diagnostic = { failureCode: issue.code, validationPath: path };
    if (path !== "$") return diagnostic;
    root ??= diagnostic;
  }
  return root;
}

export class ReviewActivity {
  readonly trace: ReviewTrace;
  constructor(
    stage: ReviewTrace["stage"],
    startedAt: number,
    private readonly refuseSecrets: (value: unknown) => void,
    private readonly write?: (trace: ReviewTrace) => void,
  ) {
    this.trace = {
      id: randomUUID(),
      stage,
      startedAt,
      updatedAt: startedAt,
      status: "running",
      githubRequests: 0,
      modelRequests: 0,
      calls: [],
    };
  }
  checkpoint() {
    this.trace.updatedAt = Date.now();
    if (!this.write) {
      this.trace.journalUnavailable = true;
      return;
    }
    try {
      this.refuseSecrets(this.trace);
      const safe = sanitizeReviewTrace(this.trace);
      if (!safe) throw new Error("Invalid trace");
      this.write(safe);
    } catch {
      this.trace.journalUnavailable = true;
    }
  }
  github() {
    if (this.trace.status !== "running") return;
    const count = ++this.trace.githubRequests;
    if ((count & (count - 1)) === 0) this.checkpoint();
  }
  #requestId(call: ReviewTraceCall, id?: string) {
    if (!id) return;
    try {
      this.refuseSecrets(id);
    } catch {
      return;
    }
    call.requestId = id;
  }
  async generate(
    stage: ReviewTraceCall["stage"],
    operation: ReviewOperation,
    model: ModelPort,
    request: ModelRequest,
  ) {
    const trace = this.trace;
    const call: ReviewTraceCall = {
      stage,
      startedAt: operation.startedAt,
      inputChars: request.messages.reduce((n, message) => n + message.content.length, 0),
    };
    trace.stage = stage;
    trace.modelRequests++;
    if (trace.calls.length === MAX_REVIEW_TRACE_CALLS) trace.calls.shift();
    trace.calls.push(call);
    this.checkpoint();
    try {
      const response = await observeModelHttp(
        (status, format, requestId) => {
          if (call.finishedAt !== undefined || call.headersAt !== undefined) return;
          call.headersAt = Date.now();
          operation.httpStatus = call.httpStatus = status;
          call.format = format;
          this.#requestId(call, requestId);
          this.checkpoint();
        },
        () => model.generate(request),
        () => {
          if (call.finishedAt !== undefined || call.firstTextAt !== undefined) return;
          call.firstTextAt = Date.now();
          this.checkpoint();
        },
      );
      if (call.finishedAt === undefined) {
        const reason = response.kind === "message" ? response.metadata?.finishReason : undefined;
        if (
          reason &&
          ["stop", "length", "content_filter", "tool_calls", "function_call"].includes(reason)
        )
          call.finishReason = reason;
        if (stage === "formal") trace.stage = "validation";
      }
      return response;
    } catch (error) {
      if (call.finishedAt === undefined) {
        const code =
          isModelPortError(error) && Object.hasOwn(modelFailureCodes, error.code)
            ? error.code
            : error instanceof WorkspaceRejection && error.code === "credential_disclosure_refused"
              ? error.code
              : "model_failed";
        call.failureCode = code;
        if (error instanceof ProviderTransportError) {
          if (error.httpStatus !== undefined) call.httpStatus = error.httpStatus;
          const diagnostic = error instanceof ProviderUpstreamError ? error : error.rateLimit;
          if (diagnostic?.reason) call.reason = diagnostic.reason;
          this.#requestId(call, diagnostic?.requestId);
          if (error instanceof ProviderUpstreamError && error.upstreamCode)
            call.upstreamCode = error.upstreamCode;
          if (code === "invalid_response") {
            const reason = responseIssues[error.message]?.[0];
            if (reason) call.reason = reason;
          }
        }
      }
      throw error;
    } finally {
      if (call.finishedAt === undefined) {
        call.finishedAt = Date.now();
        this.checkpoint();
      }
    }
  }
  assess(state: AnalysisResult) {
    if (this.trace.status !== "running") return;
    const report = state.report;
    let code: string | undefined;
    let validation: ValidationDiagnostic | undefined;
    if (state.status !== "completed") {
      if (!report) {
        validation = validationDiagnostic(state.issues);
        code = knownReviewCode(state.issues?.[0]?.code);
      } else if (report.schema === "lorelum.judge.code-evaluation-report/v1") {
        const attempt = report.execution?.attempts[0];
        validation = validationDiagnostic(attempt?.issues);
        code = report.issues.some((issue) => issue.code === "timeout")
          ? "timeout"
          : (knownReviewCode(attempt?.failure?.code) ??
            knownReviewCode(report.preparation.findLast((entry) => entry.error)?.error) ??
            knownReviewCode(report.issues.find((issue) => issue.fatal)?.code) ??
            knownReviewCode(report.issues.at(-1)?.code));
      } else code = knownReviewCode(report.error) ?? knownReviewCode(report.gaps[0]?.code);
    }
    const call = this.trace.calls.at(-1);
    if (call && call.finishedAt === undefined) {
      call.finishedAt = Date.now();
      call.failureCode = code ?? "model_failed";
    }
    if (validation) {
      this.trace.stage = "validation";
      Object.assign(this.trace, validation);
    } else if (state.status !== "completed") {
      code = code === "timeout" ? code : (call?.failureCode ?? code);
      if (code) this.trace.failureCode ??= code;
      else if (state.status !== "partial") this.trace.failureCode ??= "review_failed";
    }
  }
  finish(status: AnalysisResult["status"]) {
    this.trace.status = status === "completed" || status === "partial" ? status : "failed";
    this.checkpoint();
  }
  cancel() {
    this.trace.status = "cancelled";
    this.trace.failureCode = "cancelled";
    const call = this.trace.calls.at(-1);
    if (call && call.finishedAt === undefined) {
      call.finishedAt = Date.now();
      call.failureCode = "cancelled";
    }
    this.checkpoint();
  }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${name} must be a nonempty string`);
  return value;
}
export function restoredProgress(value: unknown): ReviewProgress {
  const input = object(value);
  const count = (n: unknown): number => {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
      throw new Error("Invalid saved activity");
    return n;
  };
  if (
    input.modelPending !== false ||
    input.githubPending !== 0 ||
    !Array.isArray(input.operations) ||
    input.operations.length > 100
  )
    throw new Error("Invalid saved activity");
  return {
    startedAt: count(input.startedAt),
    endedAt: count(input.endedAt),
    githubRequests: count(input.githubRequests),
    githubPending: 0,
    modelRequests: count(input.modelRequests),
    modelPending: false,
    operations: input.operations.map((entry): ReviewOperation => {
      const op = object(entry);
      if (
        (op.kind !== "model" && op.kind !== "github") ||
        (op.status !== "completed" && op.status !== "failed" && op.status !== "cancelled")
      )
        throw new Error("Invalid saved activity");
      return {
        id: count(op.id),
        kind: op.kind,
        label: text(op.label, "activity label"),
        startedAt: count(op.startedAt),
        durationMs: count(op.durationMs),
        status: op.status,
        ...(op.httpStatus === undefined ? {} : { httpStatus: count(op.httpStatus) }),
      };
    }),
  };
}
