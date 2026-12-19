import { decodeSseEvents, readUtf8Stream } from "./sse.js";

export type ModelThinkingMode = "default" | "disabled";
export type ModelWireApi = "chat_completions" | "responses";
export type ModelReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

/** 只读脱敏心跳：仅含计数与阶段，绝不含正文、私有思考或凭据 */
export interface ModelStreamHeartbeat {
  readonly kind: "headers" | "chunk" | "sse_event" | "public_text";
  readonly httpStatus?: number;
  readonly format?: "SSE" | "JSON" | "other";
  readonly bytesReceived: number;
  readonly sseEventCount: number;
  readonly publicTextChars: number;
  readonly timestamp: number;
}

export type ModelErrorCode =
  | "invalid_config"
  | "auth_failed"
  | "rate_limited"
  | "http_error"
  | "upstream_error"
  | "stream_broken"
  | "invalid_response"
  | "empty_response"
  | "timeout"
  | "network_error"
  | "cancelled";

export type ModelErrorStage = "connect" | "headers" | "stream" | "parse";

export class ModelClientError extends Error {
  readonly code: ModelErrorCode;
  readonly stage: ModelErrorStage;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly upstreamCode?: string;
  readonly requestId?: string;

  constructor(
    code: ModelErrorCode,
    stage: ModelErrorStage,
    message: string,
    extra?: {
      readonly httpStatus?: number;
      readonly retryAfterSeconds?: number;
      readonly upstreamCode?: string;
      readonly requestId?: string;
    },
  ) {
    super(message);
    this.name = "ModelClientError";
    this.code = code;
    this.stage = stage;
    if (extra?.httpStatus !== undefined) this.httpStatus = extra.httpStatus;
    if (extra?.retryAfterSeconds !== undefined) this.retryAfterSeconds = extra.retryAfterSeconds;
    if (extra?.upstreamCode !== undefined) this.upstreamCode = extra.upstreamCode;
    if (extra?.requestId !== undefined) this.requestId = extra.requestId;
  }
}

export interface ModelCallOptions {
  /** Base URL，例如 https://api.example.com/v1（末尾斜杠自动规范化） */
  readonly endpoint: string;
  readonly model: string;
  /** 上游协议族：chat_completions（/chat/completions，默认）或 responses（/responses） */
  readonly wireApi?: ModelWireApi;
  /** 仅放在 Authorization 请求头，永不落盘或写入错误对象 */
  readonly apiKey?: string;
  /** 独立于审查档位的思考模式；默认沿用服务商默认行为 */
  readonly thinkingMode?: ModelThinkingMode;
  /** 可选推理强度（用于支持 reasoning.effort 的 Responses API 模型，例如 low / medium / high） */
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly messages: readonly ModelMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  /** 总耗时硬上限（毫秒），防止失控无限思考 */
  readonly timeoutMs?: number;
  /** 静默无数据超时（毫秒）；只要持续收到响应头或字节流就会重置，专用于快速识别真卡死连接 */
  readonly idleTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /** 测试注入点，默认使用系统 fetch */
  readonly fetch?: typeof globalThis.fetch;
  readonly onHeartbeat?: (heartbeat: ModelStreamHeartbeat) => void;
}

export interface ModelUsage {
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
}

export interface ModelCallResult {
  readonly content: string;
  readonly finishReason?: string;
  readonly requestId?: string;
  readonly format: "SSE" | "JSON";
  readonly httpStatus: number;
  readonly durationMs: number;
  readonly firstHeaderMs?: number;
  readonly firstTextMs?: number;
  readonly usage?: ModelUsage;
}

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._:/-]{1,128}$/;
const SAFE_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验并规范化模型端点地址，拒绝内嵌凭据、查询参数和片段 */
export function normalizeModelEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new ModelClientError(
      "invalid_config",
      "connect",
      "模型端点 URL 不能为空或包含空白字符。",
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ModelClientError("invalid_config", "connect", "模型端点不是合法的 URL。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ModelClientError(
      "invalid_config",
      "connect",
      "模型端点必须使用 http 或 https 协议。",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ModelClientError(
      "invalid_config",
      "connect",
      "模型端点不得包含内嵌凭据、查询参数或锚点，请单独填写 API 密钥。",
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function sanitizeRequestId(raw: unknown, apiKey?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!SAFE_ID_PATTERN.test(trimmed)) return undefined;
  if (apiKey && trimmed.includes(apiKey)) return undefined;
  return trimmed;
}

function sanitizeUpstreamCode(raw: unknown, apiKey?: string): string | undefined {
  const str = raw === 429 ? "429" : typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!str || !SAFE_CODE_PATTERN.test(str)) return undefined;
  if (apiKey && str.includes(apiKey.toLowerCase())) return undefined;
  return str;
}

function readHeaderRequestId(headers: Headers, apiKey?: string): string | undefined {
  for (const name of ["x-request-id", "request-id", "x-correlation-id", "x-amzn-requestid"]) {
    const candidate = sanitizeRequestId(headers.get(name), apiKey);
    if (candidate) return candidate;
  }
  return undefined;
}

function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  if (/^\d{1,6}$/.test(raw)) {
    const secs = Number(raw);
    return Number.isSafeInteger(secs) && secs >= 0 && secs <= 86_400 ? secs : undefined;
  }
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) {
    const diff = Math.ceil((timestamp - Date.now()) / 1000);
    return Math.max(0, Math.min(86_400, diff));
  }
  return undefined;
}

function parseUsage(raw: unknown): ModelUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const okInt = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const promptTokens = okInt(raw.prompt_tokens) ?? okInt(raw.input_tokens);
  const completionTokens = okInt(raw.completion_tokens) ?? okInt(raw.output_tokens);
  const totalTokens = okInt(raw.total_tokens);
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function extractResponsesOutputText(responseObj: Record<string, unknown>): string {
  if (typeof responseObj.output_text === "string" && responseObj.output_text.length > 0) {
    return responseObj.output_text;
  }
  const output = Array.isArray(responseObj.output) ? responseObj.output : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (isRecord(block) && block.type === "output_text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
  }
  return parts.join("");
}

function mapResponsesFinishReason(responseObj: Record<string, unknown>): string | undefined {
  const status = typeof responseObj.status === "string" ? responseObj.status : undefined;
  if (status === "completed") return "stop";
  if (status === "incomplete") {
    const details = isRecord(responseObj.incomplete_details)
      ? responseObj.incomplete_details
      : undefined;
    return details?.reason === "max_output_tokens" ? "length" : "incomplete";
  }
  return status;
}

function classifyUpstreamError(
  payload: unknown,
  httpStatus: number,
  stage: ModelErrorStage,
  headerReqId: string | undefined,
  retryAfterSeconds: number | undefined,
  apiKey?: string,
): ModelClientError {
  const envelope = isRecord(payload) ? payload : undefined;
  const errObj = envelope && isRecord(envelope.error) ? envelope.error : envelope;
  const upstreamCode =
    sanitizeUpstreamCode(errObj?.code, apiKey) ?? sanitizeUpstreamCode(errObj?.type, apiKey);
  const requestId =
    headerReqId ??
    sanitizeRequestId(envelope?.request_id, apiKey) ??
    sanitizeRequestId(errObj?.request_id, apiKey);
  const isRateLimit =
    httpStatus === 429 ||
    upstreamCode === "rate_limit_error" ||
    upstreamCode === "rate_limit_exceeded" ||
    upstreamCode === "concurrency_limit_exceeded" ||
    upstreamCode === "429";

  return new ModelClientError(
    isRateLimit ? "rate_limited" : "upstream_error",
    stage,
    isRateLimit
      ? retryAfterSeconds !== undefined
        ? `模型服务触发限流（HTTP ${httpStatus}），上游建议 ${retryAfterSeconds} 秒后继续。`
        : "模型服务触发限流或并发请求数已达上限，已停止发送。"
      : `模型服务在响应中返回了上游错误（HTTP ${httpStatus}）。`,
    {
      httpStatus,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(upstreamCode ? { upstreamCode } : {}),
      ...(requestId ? { requestId } : {}),
    },
  );
}

function buildRequestTarget(
  endpoint: string,
  model: string,
  options: ModelCallOptions,
): { url: string; body: Record<string, unknown>; wireApi: ModelWireApi } {
  const wireApi: ModelWireApi = options.wireApi ?? "chat_completions";

  if (wireApi === "responses") {
    const systemParts: string[] = [];
    const inputItems: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const msg of options.messages) {
      if (msg.role === "system") systemParts.push(msg.content);
      else inputItems.push({ role: msg.role, content: msg.content });
    }
    const body: Record<string, unknown> = {
      model,
      input: inputItems,
      stream: true,
      store: false,
    };
    if (systemParts.length > 0) body.instructions = systemParts.join("\n\n");
    if (options.reasoningEffort) {
      body.reasoning = { effort: options.reasoningEffort };
    } else if (options.thinkingMode === "disabled") {
      body.reasoning = { effort: "none" };
    }
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.maxTokens !== undefined) body.max_output_tokens = options.maxTokens;
    return { url: `${endpoint}/responses`, body, wireApi };
  }

  const body: Record<string, unknown> = {
    model,
    messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options.thinkingMode === "disabled") body.thinking = { type: "disabled" };
  if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort;
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
  return { url: `${endpoint}/chat/completions`, body, wireApi };
}

/**
 * 发起一次 OpenAI-compatible 流式模型请求（支持 Chat Completions 与 Responses API 两种协议）。
 * 规则：
 * - 绝不在内部自动重试（尤其遇到 HTTP 429 立即停下并向上报告 retryAfterSeconds）；
 * - 区分“连接静默超时（idleTimeoutMs）”与“总耗时上限（timeoutMs）”，避免误杀稳定吐帧的推理模型；
 * - 实时通过 onHeartbeat 回调只读脱敏计数，严格隔离私有思考字段和 API 密钥。
 */
export async function callOpenAiModel(options: ModelCallOptions): Promise<ModelCallResult> {
  const endpoint = normalizeModelEndpoint(options.endpoint);
  const model = options.model.trim();
  if (!model) {
    throw new ModelClientError("invalid_config", "connect", "模型名称不能为空。");
  }
  if (options.messages.length === 0) {
    throw new ModelClientError("invalid_config", "connect", "发送给模型的消息不能为空。");
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  let timeoutReason: "total" | "idle" | undefined;

  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) {
    throw new ModelClientError("cancelled", "connect", "模型请求已取消。");
  }
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const totalTimer =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? setTimeout(() => {
          timeoutReason = "total";
          controller.abort();
        }, options.timeoutMs)
      : undefined;

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        timeoutReason = "idle";
        controller.abort();
      }, options.idleTimeoutMs);
    }
  };
  resetIdleTimer();

  let bytesReceived = 0;
  let sseEventCount = 0;
  let publicTextChars = 0;
  let firstHeaderMs: number | undefined;
  let firstTextMs: number | undefined;

  const emitHeartbeat = (
    kind: ModelStreamHeartbeat["kind"],
    extra?: { httpStatus?: number; format?: "SSE" | "JSON" | "other" },
  ) => {
    options.onHeartbeat?.({
      kind,
      ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
      ...(extra?.format !== undefined ? { format: extra.format } : {}),
      bytesReceived,
      sseEventCount,
      publicTextChars,
      timestamp: Date.now(),
    });
  };

  try {
    const { url, body, wireApi } = buildRequestTarget(endpoint, model, options);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (timeoutReason) {
        throw new ModelClientError(
          "timeout",
          "connect",
          timeoutReason === "idle"
            ? "模型服务长时间未返回响应头（连接静默超时）。"
            : "连接模型服务超过总耗时上限，未收到响应头。",
        );
      }
      if (options.signal?.aborted) {
        throw new ModelClientError("cancelled", "connect", "模型请求已取消。");
      }
      throw new ModelClientError(
        "network_error",
        "connect",
        error instanceof Error ? "无法连接到模型服务端点，请检查地址和网络。" : "网络连接失败。",
      );
    }

    resetIdleTimer();
    firstHeaderMs = Math.max(0, Date.now() - startedAt);
    const requestId = readHeaderRequestId(response.headers, options.apiKey);
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const format: "SSE" | "JSON" | "other" =
      mediaType === "text/event-stream"
        ? "SSE"
        : mediaType === "application/json" || mediaType?.endsWith("+json")
          ? "JSON"
          : "other";

    emitHeartbeat("headers", { httpStatus: response.status, format });

    if (!response.ok) {
      const retryAfterSeconds =
        response.status === 429 ? parseRetryAfterSeconds(response.headers) : undefined;
      let errPayload: unknown;
      try {
        const text = await response.text();
        if (text.length <= 16_384) errPayload = JSON.parse(text);
      } catch {
        /* 忽略不可解析错误体，不向外暴露原始文本 */
      }

      if (response.status === 401 || response.status === 403) {
        throw new ModelClientError(
          "auth_failed",
          "headers",
          `模型服务鉴权失败（HTTP ${response.status}），请检查 API 密钥和模型权限。`,
          { httpStatus: response.status, ...(requestId ? { requestId } : {}) },
        );
      }
      if (response.status === 429) {
        throw classifyUpstreamError(
          errPayload,
          429,
          "headers",
          requestId,
          retryAfterSeconds,
          options.apiKey,
        );
      }
      throw new ModelClientError(
        "http_error",
        "headers",
        `模型服务返回错误状态（HTTP ${response.status}）。`,
        { httpStatus: response.status, ...(requestId ? { requestId } : {}) },
      );
    }

    if (!response.body) {
      throw new ModelClientError("empty_response", "stream", "模型服务返回了空的响应体。", {
        httpStatus: response.status,
        ...(requestId ? { requestId } : {}),
      });
    }

    const chunks = readUtf8Stream(response.body, {
      signal: controller.signal,
      onChunk: (n) => {
        resetIdleTimer();
        bytesReceived += n;
        emitHeartbeat("chunk");
      },
    });

    // 检查首段非空白字符：部分兼容网关即使挂着 SSE 响应头也可能直接返回整段 JSON
    let firstText = "";
    let isSse = format === "SSE";
    try {
      for (;;) {
        const step = await chunks.next();
        if (step.done) break;
        firstText += step.value;
        const idx = step.value.search(/\S/);
        if (idx >= 0) {
          if (step.value[idx] === "{") isSse = false;
          break;
        }
      }

      if (isSse) {
        const contentParts: string[] = [];
        let finishReason: string | undefined;
        let usage: ModelUsage | undefined;
        let doneMarkerSeen = false;

        for await (const frame of decodeSseEvents(firstText, chunks)) {
          controller.signal.throwIfAborted();
          resetIdleTimer();
          sseEventCount++;
          emitHeartbeat("sse_event");

          if (frame.event !== "error" && frame.data === "[DONE]") {
            doneMarkerSeen = true;
            break;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(frame.data);
          } catch {
            if (frame.event === "error") {
              throw classifyUpstreamError(
                undefined,
                response.status,
                "stream",
                requestId,
                undefined,
                options.apiKey,
              );
            }
            throw new ModelClientError(
              "invalid_response",
              "parse",
              "SSE 流中出现无法解析的 JSON 帧。",
              {
                httpStatus: response.status,
                ...(requestId ? { requestId } : {}),
              },
            );
          }

          if (frame.event === "error" || (isRecord(parsed) && parsed.error != null)) {
            throw classifyUpstreamError(
              parsed,
              response.status,
              "stream",
              requestId,
              undefined,
              options.apiKey,
            );
          }
          if (!isRecord(parsed)) continue;

          if (wireApi === "responses") {
            const eventType =
              typeof parsed.type === "string" && parsed.type ? parsed.type : frame.event;

            if (eventType === "response.output_text.delta" && typeof parsed.delta === "string") {
              if (parsed.delta.length > 0) {
                if (firstTextMs === undefined) firstTextMs = Math.max(0, Date.now() - startedAt);
                contentParts.push(parsed.delta);
                publicTextChars += parsed.delta.length;
                emitHeartbeat("public_text");
              }
              continue;
            }
            if (
              eventType === "response.output_text.done" &&
              contentParts.length === 0 &&
              typeof parsed.text === "string" &&
              parsed.text.length > 0
            ) {
              if (firstTextMs === undefined) firstTextMs = Math.max(0, Date.now() - startedAt);
              contentParts.push(parsed.text);
              publicTextChars += parsed.text.length;
              emitHeartbeat("public_text");
              continue;
            }
            if (eventType === "response.failed") {
              const respObj = isRecord(parsed.response) ? parsed.response : parsed;
              throw classifyUpstreamError(
                respObj,
                response.status,
                "stream",
                requestId,
                undefined,
                options.apiKey,
              );
            }
            if (eventType === "response.completed" || eventType === "response.incomplete") {
              const respObj = isRecord(parsed.response) ? parsed.response : undefined;
              if (respObj) {
                usage = parseUsage(respObj.usage) ?? usage;
                finishReason = mapResponsesFinishReason(respObj) ?? finishReason;
                if (contentParts.length === 0) {
                  const fallback = extractResponsesOutputText(respObj);
                  if (fallback.length > 0) {
                    if (firstTextMs === undefined)
                      firstTextMs = Math.max(0, Date.now() - startedAt);
                    contentParts.push(fallback);
                    publicTextChars += fallback.length;
                    emitHeartbeat("public_text");
                  }
                }
              } else {
                finishReason = eventType === "response.completed" ? "stop" : "incomplete";
              }
              doneMarkerSeen = true;
              break;
            }
            // 其他事件（如 response.reasoning_summary_text.delta / response.in_progress）只计心跳，绝不透出思考原文
            continue;
          }

          // Chat Completions SSE 帧解析
          if (parsed.usage !== undefined) usage = parseUsage(parsed.usage) ?? usage;
          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          const firstChoice = choices[0];
          if (!isRecord(firstChoice)) continue;
          if (typeof firstChoice.finish_reason === "string" && firstChoice.finish_reason) {
            finishReason = firstChoice.finish_reason;
          }
          const delta = firstChoice.delta;
          // 严格只读公开正文 delta.content，绝不读取或透出 reasoning_content / reasoning
          if (isRecord(delta) && typeof delta.content === "string" && delta.content.length > 0) {
            if (firstTextMs === undefined) firstTextMs = Math.max(0, Date.now() - startedAt);
            contentParts.push(delta.content);
            publicTextChars += delta.content.length;
            emitHeartbeat("public_text");
          }
        }

        if (!doneMarkerSeen || finishReason === undefined) {
          throw new ModelClientError(
            "stream_broken",
            "stream",
            "流式响应在正常结束前中断，未收到完整回复。",
            { httpStatus: response.status, ...(requestId ? { requestId } : {}) },
          );
        }

        const content = contentParts.join("");
        if (content.length === 0) {
          throw new ModelClientError(
            "empty_response",
            "parse",
            "模型流式结束但未返回任何正文内容。",
            {
              httpStatus: response.status,
              ...(requestId ? { requestId } : {}),
            },
          );
        }

        return {
          content,
          finishReason,
          ...(requestId ? { requestId } : {}),
          format: "SSE",
          httpStatus: response.status,
          durationMs: Math.max(0, Date.now() - startedAt),
          firstHeaderMs,
          ...(firstTextMs !== undefined ? { firstTextMs } : {}),
          ...(usage ? { usage } : {}),
        };
      }

      // 非 SSE：消费完同一响应流并按单个完整 JSON 解析（绝不重发请求）
      let fullText = firstText;
      for await (const chunk of chunks) fullText += chunk;

      let payload: unknown;
      try {
        payload = JSON.parse(fullText);
      } catch {
        throw new ModelClientError("invalid_response", "parse", "模型返回的响应不是合法 JSON。", {
          httpStatus: response.status,
          ...(requestId ? { requestId } : {}),
        });
      }
      if (!isRecord(payload)) {
        throw new ModelClientError(
          "invalid_response",
          "parse",
          "模型返回的 JSON 根节点不是对象。",
          {
            httpStatus: response.status,
            ...(requestId ? { requestId } : {}),
          },
        );
      }
      if (payload.error != null) {
        throw classifyUpstreamError(
          payload,
          response.status,
          "parse",
          requestId,
          undefined,
          options.apiKey,
        );
      }

      let content = "";
      let finishReason: string | undefined;
      if (wireApi === "responses") {
        content = extractResponsesOutputText(payload);
        finishReason = mapResponsesFinishReason(payload);
      } else {
        const firstChoice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
        const message =
          isRecord(firstChoice) && isRecord(firstChoice.message) ? firstChoice.message : undefined;
        content = typeof message?.content === "string" ? message.content : "";
        finishReason =
          isRecord(firstChoice) && typeof firstChoice.finish_reason === "string"
            ? firstChoice.finish_reason
            : undefined;
      }

      if (content.length === 0) {
        throw new ModelClientError("empty_response", "parse", "模型回复缺少非空文本正文。", {
          httpStatus: response.status,
          ...(requestId ? { requestId } : {}),
        });
      }
      firstTextMs = Math.max(0, Date.now() - startedAt);
      publicTextChars = content.length;
      emitHeartbeat("public_text");
      const usage = parseUsage(payload.usage);

      return {
        content,
        ...(finishReason ? { finishReason } : {}),
        ...(requestId ? { requestId } : {}),
        format: "JSON",
        httpStatus: response.status,
        durationMs: Math.max(0, Date.now() - startedAt),
        firstHeaderMs,
        firstTextMs,
        ...(usage ? { usage } : {}),
      };
    } catch (error) {
      if (error instanceof ModelClientError) throw error;
      if (timeoutReason) {
        const msg =
          timeoutReason === "idle"
            ? "模型响应流长时间无任何新数据（静默断流超时）。"
            : publicTextChars === 0 && sseEventCount > 0
              ? `模型持续思考超过总耗时上限仍未输出正文（已收到 ${sseEventCount} 条流式帧）；建议在模型设置中降低推理强度、关闭深度思考或切换更快的模型。`
              : "接收模型流式响应超过总耗时上限，未能收完回复。";
        throw new ModelClientError("timeout", "stream", msg, {
          httpStatus: response.status,
          ...(requestId ? { requestId } : {}),
        });
      }
      if (options.signal?.aborted) {
        throw new ModelClientError("cancelled", "stream", "模型请求已取消。", {
          httpStatus: response.status,
          ...(requestId ? { requestId } : {}),
        });
      }
      throw new ModelClientError(
        "stream_broken",
        "stream",
        "读取模型响应流时连接中断或解码失败。",
        {
          httpStatus: response.status,
          ...(requestId ? { requestId } : {}),
        },
      );
    } finally {
      await chunks.return();
    }
  } finally {
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
