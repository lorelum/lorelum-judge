import { identityOf } from "@lorelum/judge-protocol";
import {
  type ModelPort,
  type ModelRequest,
  type ModelResponse,
  validateGenerationConfig,
} from "@lorelum/judge-runtime";

import { completionText } from "./body.js";
import { ProviderReplyError, ProviderTransportError } from "./errors.js";
import {
  type ProviderRateLimit,
  rateLimitReason,
  readRateLimit,
  requestId,
  safeRequestId,
} from "./rate-limit.js";
import { readEventStream } from "./sse.js";
import { isRecord } from "./type-guards.js";

export {
  type ProviderErrorCode,
  type ProviderNetworkReason,
  ProviderReplyError,
  type ProviderResponseReason,
  ProviderTransportError,
} from "./errors.js";
export type { ProviderRateLimit } from "./rate-limit.js";
export { requestId as readProviderRequestId } from "./rate-limit.js";

export const OPENAI_CHAT_COMPLETIONS_PROTOCOL = "openai.chat-completions/v1";
export const PROVIDER_LABEL = "openai-compatible";
export const PROVIDER_ADAPTER_VERSION = "1";
export const DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION = `${PROVIDER_ADAPTER_VERSION}/deepseek-thinking-disabled`;

const upstreamCodes: Record<string, true> = {
  "429": true,
  authentication_error: true,
  invalid_api_key: true,
  permission_denied: true,
  model_not_found: true,
  invalid_request_error: true,
  context_length_exceeded: true,
  content_filter: true,
  content_policy_violation: true,
  rate_limit_error: true,
  rate_limit_exceeded: true,
  too_many_requests: true,
  insufficient_quota: true,
  insufficient_balance: true,
  server_error: true,
  internal_server_error: true,
  server_overloaded: true,
};

function upstreamCode(value: unknown, apiKey: string | undefined): string | undefined {
  const code = value === 429 ? "429" : value;
  if (typeof code !== "string" || code.length > 64) return undefined;
  const normalized = code.toLowerCase();
  return Object.hasOwn(upstreamCodes, normalized) && !(apiKey && normalized.includes(apiKey))
    ? normalized
    : undefined;
}

/** An explicit upstream error in the body of a successful HTTP response. */
export class ProviderUpstreamError extends ProviderTransportError {
  readonly upstreamCode: string | undefined;
  readonly reason: ProviderRateLimit["reason"];
  readonly requestId: string | undefined;

  constructor(response: Response, payload: unknown, apiKey: string | undefined) {
    super(
      "upstream_error",
      "the upstream service reported an error in the response body",
      response.status,
    );
    const envelope = isRecord(payload) ? payload : undefined;
    const error = envelope?.error ?? payload;
    const fields = isRecord(error) ? error : undefined;
    this.upstreamCode = upstreamCode(fields?.code, apiKey) ?? upstreamCode(fields?.type, apiKey);
    this.reason = rateLimitReason(error);
    this.requestId =
      requestId(response.headers, apiKey) ??
      safeRequestId(envelope?.request_id, apiKey) ??
      safeRequestId(fields?.request_id, apiKey);
  }
}

export interface EndpointDescription {
  /** Normalized URL without a trailing slash; credentials and query are refused. */
  readonly url: string;
  readonly identity: `sha256:${string}`;
}

export interface OpenAiCompatibleConfig {
  /** Base URL, for example `https://api.example.test/v1`. */
  readonly endpoint: string;
  /** Sent as a bearer token. Never part of endpoint identity or records. */
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  /** Request Chat Completions SSE; generate still returns a single complete message. */
  readonly stream?: boolean;
  /** Host-side notification once per reply upon decoding its first nonempty public text. */
  readonly onFirstText?: () => void;
  /** Opt in to DeepSeek's non-thinking mode; omit to preserve endpoint defaults. */
  readonly deepseekThinking?: "disabled";
  /** Test seam. Defaults to the runtime fetch. */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * Validates the configured endpoint and computes its identity from the URL the
 * adapter actually uses. Only trailing slashes used to join `/chat/completions`
 * are removed; path, port, and scheme stay meaningful. User info, query strings,
 * fragments, and whitespace are rejected so credentials cannot enter identity.
 */
export function describeEndpoint(raw: string): EndpointDescription {
  if (typeof raw !== "string" || raw.length === 0 || /\s/.test(raw)) {
    throw new ProviderTransportError("invalid_endpoint", "endpoint must be a non-empty URL");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProviderTransportError("invalid_endpoint", "endpoint is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderTransportError("invalid_endpoint", "endpoint must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ProviderTransportError("invalid_endpoint", "endpoint must not contain credentials");
  }
  if (url.search !== "") {
    throw new ProviderTransportError(
      "invalid_endpoint",
      "endpoint must not contain a query; pass credentials separately",
    );
  }
  if (url.hash !== "") {
    throw new ProviderTransportError("invalid_endpoint", "endpoint must not contain a fragment");
  }
  const normalized = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  const identity = identityOf("lorelum.judge.endpoint/v1", normalized);
  if (!identity.ok) {
    throw new ProviderTransportError(
      "invalid_endpoint",
      `endpoint identity could not be computed: ${identity.error.reason}`,
    );
  }
  return { url: normalized, identity: identity.identity };
}

function unsupported(message: string): ProviderTransportError {
  return new ProviderTransportError("unsupported_config", message);
}

function checkedGeneration(config: ModelRequest["config"]): NonNullable<ModelRequest["config"]> {
  const checked = validateGenerationConfig(config);
  if (!checked.ok) {
    throw unsupported(checked.issues[0]?.message ?? "invalid generation configuration");
  }
  return checked.value;
}

function requestBody(
  request: ModelRequest,
  config: NonNullable<ModelRequest["config"]>,
  stream: boolean,
  deepseekThinking: OpenAiCompatibleConfig["deepseekThinking"],
): Record<string, unknown> {
  if (request.tools.length > 0) {
    throw unsupported("tool calling is not supported by the text provider");
  }
  const body: Record<string, unknown> = {
    model: config.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
  if (deepseekThinking !== undefined) body.thinking = { type: deepseekThinking };
  if (config.temperature !== undefined) body.temperature = config.temperature;
  if (config.topP !== undefined) body.top_p = config.topP;
  if (config.maxTokens !== undefined) body.max_tokens = config.maxTokens;
  if (config.seed !== undefined) body.seed = config.seed;
  return body;
}

interface ResponseFacts {
  readonly content: string;
  readonly metadata: NonNullable<Extract<ModelResponse, { kind: "message" }>["metadata"]>;
}

function readResponse(
  payload: unknown,
  response: Response,
  apiKey: string | undefined,
): ResponseFacts {
  const { status } = response;
  if (!isRecord(payload)) {
    throw ProviderReplyError.invalid("non_object", status);
  }
  if (payload.error != null) throw new ProviderUpstreamError(response, payload, apiKey);
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw ProviderReplyError.invalid("no_choices", status);
  }
  const first: unknown = choices[0];
  if (!isRecord(first)) {
    throw ProviderReplyError.invalid("invalid_choice", status);
  }
  const message = first.message;
  if (!isRecord(message) || typeof message.content !== "string") {
    throw ProviderReplyError.invalid("no_text_content", status);
  }
  return responseFacts(message.content, status, payload, first.finish_reason);
}

function responseFacts(
  content: string,
  status: number,
  payload: Record<string, unknown>,
  finishReason: unknown,
): ResponseFacts {
  if (content.length === 0) {
    throw new ProviderTransportError("empty_response", "the response text is empty", status);
  }

  const metadata: NonNullable<Extract<ModelResponse, { kind: "message" }>["metadata"]> = {
    provider: PROVIDER_LABEL,
    status: String(status),
    ...(typeof payload.id === "string" && payload.id.length > 0 ? { responseId: payload.id } : {}),
    ...(typeof payload.model === "string" && payload.model.length > 0
      ? { model: payload.model }
      : {}),
    ...(typeof finishReason === "string" && finishReason.length > 0 ? { finishReason } : {}),
  };
  const usage = payload.usage;
  if (isRecord(usage)) {
    const promptTokens =
      typeof usage.prompt_tokens === "number" &&
      Number.isSafeInteger(usage.prompt_tokens) &&
      usage.prompt_tokens >= 0
        ? usage.prompt_tokens
        : undefined;
    const completionTokens =
      typeof usage.completion_tokens === "number" &&
      Number.isSafeInteger(usage.completion_tokens) &&
      usage.completion_tokens >= 0
        ? usage.completion_tokens
        : undefined;
    const totalTokens =
      typeof usage.total_tokens === "number" &&
      Number.isSafeInteger(usage.total_tokens) &&
      usage.total_tokens >= 0
        ? usage.total_tokens
        : undefined;
    if (promptTokens !== undefined || completionTokens !== undefined || totalTokens !== undefined) {
      return {
        content,
        metadata: {
          ...metadata,
          usage: {
            ...(promptTokens === undefined ? {} : { promptTokens }),
            ...(completionTokens === undefined ? {} : { completionTokens }),
            ...(totalTokens === undefined ? {} : { totalTokens }),
          },
        },
      };
    }
  }
  return { content, metadata };
}

async function readStreamingResponse(
  response: Response,
  signal: AbortSignal,
  events: AsyncIterable<{ event: string; data: string }>,
  apiKey: string | undefined,
  onFirstText: (() => void) | undefined,
): Promise<ResponseFacts> {
  const metadata: Record<string, unknown> = {};
  const content: string[] = [];
  let finishReason: string | undefined;
  for await (const { event, data } of events) {
    signal.throwIfAborted();
    // An explicit SSE error is terminal even with empty, malformed or oversized data.
    if (event === "error" && data.length > 8192)
      throw new ProviderUpstreamError(response, undefined, apiKey);
    if (event !== "error" && data === "[DONE]") {
      if (finishReason === undefined)
        throw ProviderReplyError.invalid("unfinished_choice", response.status);
      return responseFacts(content.join(""), response.status, metadata, finishReason);
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      if (event === "error") throw new ProviderUpstreamError(response, undefined, apiKey);
      throw ProviderReplyError.invalid("invalid_json_event", response.status);
    }
    if (event === "error" || (isRecord(chunk) && chunk.error != null))
      throw new ProviderUpstreamError(response, chunk, apiKey);
    if (!isRecord(chunk)) throw ProviderReplyError.invalid("invalid_stream", response.status);
    if (!Array.isArray(chunk.choices))
      throw ProviderReplyError.invalid("missing_stream_choices", response.status);
    for (const key of ["id", "model"] as const) {
      const value = chunk[key];
      if (typeof value !== "string" || !value) continue;
      if (metadata[key] !== undefined && metadata[key] !== value)
        throw ProviderReplyError.invalid("mismatched_chunk", response.status);
      metadata[key] = value;
    }
    if (isRecord(chunk.usage)) metadata.usage = chunk.usage;
    // Providers may send separate metadata chunks (e.g. final usage) without choices.
    if (chunk.choices.length === 0) continue;
    const choice: unknown = chunk.choices[0];
    if (chunk.choices.length !== 1)
      throw ProviderReplyError.invalid("multiple_stream_choices", response.status);
    if (!isRecord(choice))
      throw ProviderReplyError.invalid("invalid_stream_choice", response.status);
    if (choice.index !== undefined && choice.index !== 0)
      throw ProviderReplyError.invalid("unexpected_choice_index", response.status);
    if (finishReason !== undefined)
      throw ProviderReplyError.invalid("choice_after_finish", response.status);
    if (choice.finish_reason != null) {
      if (typeof choice.finish_reason !== "string" || !choice.finish_reason)
        throw ProviderReplyError.invalid("invalid_finish_reason", response.status);
      finishReason = choice.finish_reason;
    }
    const delta = choice.delta;
    if (delta == null && finishReason !== undefined) continue;
    if (!isRecord(delta)) throw ProviderReplyError.invalid("invalid_delta", response.status);
    // Never use reasoning_content, reasoning, or any other private provider field.
    if (delta.content != null) {
      if (typeof delta.content !== "string")
        throw ProviderReplyError.invalid("invalid_delta_content", response.status);
      if (delta.content) {
        if (content.length === 0) onFirstText?.();
        content.push(delta.content);
      }
    }
  }
  throw ProviderReplyError.network("premature_eof", response.status);
}

/**
 * Creates an OpenAI Chat Completions text provider. It sends exactly
 * the requested model and explicit parameters, never retries, never switches
 * models, and never interprets the response beyond the transport envelope.
 */
export function createOpenAiCompatibleModel(config: OpenAiCompatibleConfig): ModelPort {
  const endpoint = describeEndpoint(config.endpoint);
  if (config.apiKey !== undefined && config.apiKey.length === 0) {
    throw new ProviderTransportError("unsupported_config", "apiKey must not be empty");
  }
  if (
    config.timeoutMs !== undefined &&
    (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1)
  ) {
    throw unsupported("timeoutMs must be a positive safe integer");
  }
  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new ProviderTransportError("unsupported_config", "this runtime does not provide fetch");
  }
  const url = `${endpoint.url}/chat/completions`;
  const stream = config.stream === true;
  const { deepseekThinking } = config;
  if (deepseekThinking !== undefined && deepseekThinking !== "disabled") {
    throw unsupported("deepseekThinking must be disabled when specified");
  }

  return {
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const generation = checkedGeneration(request.config);
      const body = requestBody(request, generation, stream, deepseekThinking);
      if (request.signal.aborted) {
        throw new ProviderTransportError("cancelled", "the request was cancelled");
      }

      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort();
      request.signal.addEventListener("abort", abort, { once: true });
      const timer =
        config.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, config.timeoutMs);

      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: stream ? "text/event-stream, application/json" : "application/json",
        };
        if (config.apiKey !== undefined) {
          headers.authorization = `Bearer ${config.apiKey}`;
        }
        let response: Response;
        try {
          response = await fetchImpl(url, {
            method: "POST",
            redirect: "error",
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch (error) {
          if (timedOut) {
            throw new ProviderTransportError("timeout", "the model request timed out");
          }
          if (request.signal.aborted) {
            throw new ProviderTransportError("cancelled", "the request was cancelled");
          }
          throw ProviderReplyError.network("endpoint_unreachable", undefined, error);
        }

        if (!response.ok) {
          const rateLimit =
            response.status === 429
              ? await readRateLimit(response, controller.signal, config.apiKey)
              : undefined;
          if (response.status !== 429) void response.body?.cancel().catch(() => {});
          throw new ProviderTransportError(
            "http_error",
            `the model endpoint returned HTTP ${response.status}`,
            response.status,
            rateLimit,
          );
        }

        // Some compatible endpoints answer stream:true with one complete JSON
        // response. Consume that same response; never resend the request.
        const mediaType = response.headers
          .get("content-type")
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase();
        let streamingResponse = stream && mediaType === "text/event-stream";
        const chunks = completionText(response, controller.signal);
        let facts: ResponseFacts;
        try {
          let text = "";
          if (streamingResponse) {
            // Some gateways leave the SSE header on a complete JSON object.
            // Inspect this body, without cloning it or issuing another request.
            for (;;) {
              const part = await chunks.next();
              if (part.done) break;
              text += part.value;
              const first = part.value.search(/\S/);
              if (first >= 0) {
                streamingResponse = part.value[first] !== "{";
                break;
              }
            }
          }
          if (streamingResponse) {
            facts = await readStreamingResponse(
              response,
              controller.signal,
              readEventStream(text, chunks),
              config.apiKey,
              config.onFirstText,
            );
          } else {
            for await (const chunk of chunks) text += chunk;
            let payload: unknown;
            try {
              payload = JSON.parse(text);
            } catch {
              throw ProviderReplyError.invalid("invalid_json", response.status);
            }
            facts = readResponse(payload, response, config.apiKey);
          }
          controller.signal.throwIfAborted();
          if (!streamingResponse) config.onFirstText?.();
        } catch (error) {
          if (timedOut) {
            throw new ProviderTransportError(
              "timeout",
              "the model request timed out",
              response.status,
            );
          }
          if (request.signal.aborted) {
            throw new ProviderTransportError(
              "cancelled",
              "the request was cancelled",
              response.status,
            );
          }
          if (error instanceof ProviderTransportError) throw error;
          throw ProviderReplyError.network("body_read_failed", response.status, error);
        } finally {
          await chunks.return();
        }
        return { kind: "message", content: facts.content, metadata: facts.metadata };
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", abort);
      }
    },
  };
}
