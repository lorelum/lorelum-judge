export interface ReviewTraceCall {
  readonly stage: "preparation" | "formal" | "suggestions";
  readonly startedAt: number;
  headersAt?: number;
  httpStatus?: number;
  format?: "SSE" | "JSON" | "其他";
  firstTextAt?: number;
  finishedAt?: number;
  inputChars?: number;
  finishReason?: string;
  upstreamCode?: string;
  failureCode?: string;
  reason?: string;
  requestId?: string;
}

/** The last observed checkpoint; a saved running checkpoint is not a liveness signal. */
export interface ReviewTrace {
  readonly id: string;
  readonly startedAt: number;
  updatedAt: number;
  stage: "source" | ReviewTraceCall["stage"] | "validation";
  status: "running" | "completed" | "partial" | "failed" | "cancelled";
  githubRequests: number;
  modelRequests: number;
  calls: ReviewTraceCall[];
  failureCode?: string;
  validationPath?: string;
  journalUnavailable?: boolean;
}

export const MAX_REVIEW_TRACE_CALLS = 64;
export const reviewTraceId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const requestId =
  /^(?:(?:req|request)[_-][a-f0-9]+(?:-[a-f0-9]+)*|[a-f0-9]{16,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
// Validation paths can include untrusted object keys. Share this allowlist between
// checkpoint creation and journal restoration; never persist arbitrary schema paths.
export const reviewFieldPath =
  /^\$(?:\.(?:schema|result|summary|problems|pending|followUps|verdicts|id|text|criterionId|criterionIds|problemIds|evidenceIds|verdict|rationale|title|severity|condition|impact|locations|attribution|itemId|startLine|endLine|question|reason|reference|outcome|execution|attempts|rawResult|suggestions|omissions|read|kind|path|side)|\[(?:0|[1-9]\d{0,5})\]){0,12}$/;
const failures = new Set(
  `unsupported_config invalid_endpoint http_error upstream_error timeout cancelled network_error empty_response invalid_response github_pr_unavailable sources_failed source_changed source_identity_conflict preparation_failed evaluation_failed unsupported_requirement review_failed truncated_response unsupported_response_kind malformed_json duplicate_key invalid_input invalid_output invalid_wrapper invalid_shape no_valid_verdict model_failed prompt_invalid missing_evidence incomplete_material version_mismatch invisible_location uncovered missing_follow_up unknown_follow_up schema report_mismatch anchor_mismatch duplicate_criterion duplicate_primary_evidence criterion_mismatch verdict_not_allowed verdict_without_evidence evidence_not_declared duplicate_evidence invalid_criterion missing_verdict duplicate_verdict unknown_criterion identity_mismatch evidence_item_invalid duplicate_evidence_item evidence_not_in_bundle verdict_unsupported invalid_applicability not_applicable invalid_entry credential_disclosure_refused github_network_error github_visibility github_repository_mismatch github_unreadable_metadata UNKNOWN_CERTIFICATE_VERIFICATION_ERROR UNABLE_TO_VERIFY_LEAF_SIGNATURE CERT_HAS_EXPIRED ECONNRESET ETIMEDOUT ENOTFOUND EAI_AGAIN ECONNREFUSED`.split(
    " ",
  ),
);
const reasons = new Set(
  `requests tokens quota concurrency capacity unexpected_format invalid_json_event unfinished_choice invalid_stream mismatched_chunk non_object invalid_choice invalid_json no_choices no_text_content`.split(
    " ",
  ),
);
const upstreamCodes = new Set(
  `429 authentication_error invalid_api_key permission_denied model_not_found invalid_request_error context_length_exceeded content_filter content_policy_violation rate_limit_error rate_limit_exceeded too_many_requests insufficient_quota insufficient_balance server_error internal_server_error server_overloaded`.split(
    " ",
  ),
);
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const oneOf = <const T extends string>(v: unknown, ...values: T[]): v is T =>
  values.some((item) => item === v);
export const isReviewFailureCode = (v: unknown): v is string =>
  typeof v === "string" && (failures.has(v) || /^github_http_[1-5]\d\d$/.test(v));

/** Project, never spread, input. The same boundary is used on live writes and legacy JSON reads. */
export function sanitizeReviewTrace(value: unknown): ReviewTrace | undefined {
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    !reviewTraceId.test(value.id) ||
    !count(value.startedAt) ||
    !count(value.updatedAt) ||
    !count(value.githubRequests) ||
    !count(value.modelRequests) ||
    !oneOf(value.stage, "source", "preparation", "formal", "validation", "suggestions") ||
    !oneOf(value.status, "running", "completed", "partial", "failed", "cancelled") ||
    !Array.isArray(value.calls) ||
    value.calls.length > value.modelRequests
  )
    return undefined;
  const trace: ReviewTrace = {
    id: value.id,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    stage: value.stage,
    status: value.status,
    githubRequests: value.githubRequests,
    modelRequests: value.modelRequests,
    calls: [],
  };
  for (
    let i = Math.max(0, value.calls.length - MAX_REVIEW_TRACE_CALLS);
    i < value.calls.length;
    i++
  ) {
    const source: unknown = value.calls[i];
    if (
      !record(source) ||
      !oneOf(source.stage, "preparation", "formal", "suggestions") ||
      !count(source.startedAt)
    )
      return undefined;
    const call: ReviewTraceCall = { stage: source.stage, startedAt: source.startedAt };
    for (const key of ["headersAt", "firstTextAt", "finishedAt", "inputChars"] as const) {
      const n = source[key];
      if (count(n)) call[key] = n;
    }
    if (count(source.httpStatus) && source.httpStatus >= 100 && source.httpStatus <= 599)
      call.httpStatus = source.httpStatus;
    if (oneOf(source.format, "SSE", "JSON", "其他")) call.format = source.format;
    if (
      oneOf(source.finishReason, "stop", "length", "content_filter", "tool_calls", "function_call")
    )
      call.finishReason = source.finishReason;
    if (isReviewFailureCode(source.failureCode)) call.failureCode = source.failureCode;
    if (typeof source.reason === "string" && reasons.has(source.reason))
      call.reason = source.reason;
    if (typeof source.upstreamCode === "string" && upstreamCodes.has(source.upstreamCode))
      call.upstreamCode = source.upstreamCode;
    if (
      typeof source.requestId === "string" &&
      source.requestId.length <= 128 &&
      requestId.test(source.requestId)
    )
      call.requestId = source.requestId;
    trace.calls.push(call);
  }
  if (isReviewFailureCode(value.failureCode)) trace.failureCode = value.failureCode;
  if (
    typeof value.validationPath === "string" &&
    value.validationPath.length <= 256 &&
    reviewFieldPath.test(value.validationPath)
  )
    trace.validationPath = value.validationPath;
  if (typeof value.journalUnavailable === "boolean")
    trace.journalUnavailable = value.journalUnavailable;
  return trace;
}
