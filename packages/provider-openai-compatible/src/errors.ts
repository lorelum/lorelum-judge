import { ModelPortError } from "@lorelum/judge-runtime";
import type { ProviderRateLimit } from "./rate-limit.js";
import { isRecord } from "./type-guards.js";

export type ProviderErrorCode =
  | "unsupported_config"
  | "invalid_endpoint"
  | "http_error"
  | "upstream_error"
  | "timeout"
  | "cancelled"
  | "network_error"
  | "empty_response"
  | "invalid_response";

/** Transport errors never carry the raw response, endpoint, headers or underlying exception. */
export class ProviderTransportError extends ModelPortError {
  declare readonly code: ProviderErrorCode;
  readonly rateLimit?: ProviderRateLimit;

  constructor(
    code: ProviderErrorCode,
    message: string,
    httpStatus?: number,
    rateLimit?: ProviderRateLimit,
  ) {
    super(code, message, httpStatus);
    this.name = "ProviderTransportError";
    if (rateLimit !== undefined) this.rateLimit = rateLimit;
  }
}

const responseIssues = {
  missing_body: "the model returned no response body",
  advertised_byte_limit: "the advertised model response exceeds the byte limit",
  response_byte_limit: "the model response exceeds the byte limit",
  invalid_utf8: "the model response is not valid UTF-8",
  invalid_json: "the model endpoint did not return JSON",
  non_object: "response is not a JSON object",
  no_choices: "response has no choices",
  invalid_choice: "the first choice is not an object",
  no_text_content: "the response contains no text content",
  invalid_json_event: "invalid JSON event",
  unfinished_choice: "no finished choice before DONE",
  invalid_stream: "the stream event is not a chat completion object",
  missing_stream_choices: "the stream event has no choices array",
  mismatched_chunk: "mismatched stream metadata",
  multiple_stream_choices: "the stream event has multiple choices",
  invalid_stream_choice: "the stream choice is not an object",
  unexpected_choice_index: "the stream choice index is not zero",
  choice_after_finish: "the stream contains another choice after its finish reason",
  invalid_finish_reason: "the stream finish reason is not a nonempty string",
  invalid_delta: "the stream choice has no delta object",
  invalid_delta_content: "the stream text delta is not a string",
};
export type ProviderResponseReason = keyof typeof responseIssues;

const networkStages = {
  endpoint_unreachable: "the model endpoint could not be reached",
  body_read_failed: "the model response body could not be read",
  premature_eof: "the model stream ended before its completion marker",
};
const networkCodes = {
  ECONNRESET: "the connection was reset",
  ECONNREFUSED: "the connection was refused",
  ETIMEDOUT: "the connection timed out",
  ENOTFOUND: "the hostname could not be resolved",
  EAI_AGAIN: "hostname resolution temporarily failed",
  UNKNOWN_CERTIFICATE_VERIFICATION_ERROR: "TLS certificate verification failed",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "the TLS certificate chain could not be verified",
  CERT_HAS_EXPIRED: "the TLS certificate expired",
  UND_ERR_SOCKET: "the socket connection failed",
  UND_ERR_CONNECT_TIMEOUT: "the connection timed out",
  UND_ERR_HEADERS_TIMEOUT: "the response headers timed out",
  UND_ERR_BODY_TIMEOUT: "reading the response body timed out",
};
export type ProviderNetworkReason = keyof typeof networkStages | keyof typeof networkCodes;

/** A bounded transport fact; consumers never have to parse exception messages. */
export class ProviderReplyError extends ProviderTransportError {
  private constructor(
    code: "invalid_response" | "network_error",
    readonly reason: ProviderResponseReason | ProviderNetworkReason,
    message: string,
    status?: number,
  ) {
    super(code, message, status);
  }

  static invalid(reason: ProviderResponseReason, status: number): ProviderReplyError {
    return new ProviderReplyError("invalid_response", reason, responseIssues[reason], status);
  }

  static network(
    stage: keyof typeof networkStages,
    status?: number,
    error?: unknown,
  ): ProviderReplyError {
    if (isRecord(error)) {
      for (const code of [error.code, isRecord(error.cause) ? error.cause.code : undefined]) {
        if (typeof code === "string" && Object.hasOwn(networkCodes, code)) {
          const reason = code as keyof typeof networkCodes;
          return new ProviderReplyError("network_error", reason, networkCodes[reason], status);
        }
      }
    }
    return new ProviderReplyError("network_error", stage, networkStages[stage], status);
  }
}
