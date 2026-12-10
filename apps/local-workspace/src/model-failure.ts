import { isModelPortError } from "@lorelum/judge-runtime";
import { ProviderTransportError, ProviderUpstreamError } from "@lorelum/provider-openai-compatible";

const rateLimitReasons = {
  requests: "请求频率已达上限。",
  tokens: "令牌（token）用量已达限流阈值。",
  quota: "配额受限，请核对该模型或项目的可用配额。",
  concurrency: "并发请求数已达上限。",
  capacity: "服务容量不足。",
};

export function rateLimitFailureMessage(rateLimit?: ProviderTransportError["rateLimit"]): string {
  const reason = rateLimit?.reason;
  const detail = reason
    ? `上游报告：${rateLimitReasons[reason]}`
    : "上游限流原因未知，请查看服务商的请求日志。";
  let message = `模型服务返回 HTTP 429。${detail}`;
  if (rateLimit?.retryAfterSeconds !== undefined)
    message += ` 上游建议在 ${rateLimit.retryAfterSeconds} 秒后重试。`;
  if (rateLimit?.requestId) message += ` 上游请求 ID：${rateLimit.requestId}`;
  return message;
}

export function upstreamFailureMessage(status?: number, error?: ProviderUpstreamError): string {
  let message = `模型服务在响应正文中报告了错误${status === undefined ? "" : `（HTTP ${status}）`}。`;
  if (error?.upstreamCode) message += ` 上游错误码：${error.upstreamCode}。`;
  if (error?.reason) message += ` 上游报告：${rateLimitReasons[error.reason]}`;
  if (!error?.reason && !error?.upstreamCode)
    message += " 没有记录具体原因，请查看服务商的请求日志。";
  if (error?.requestId) message += ` 上游请求 ID：${error.requestId}`;
  return message;
}

// Only adapter-owned literals have a journal representation.
export const responseIssues: Record<string, readonly [string, string]> = {
  "expected a chat completion stream": ["unexpected_format", "响应类型不是预期的 JSON 或事件流。"],
  "invalid JSON event": ["invalid_json_event", "响应流中有无法解析的 JSON 事件。"],
  "no finished choice before DONE": [
    "unfinished_choice",
    "服务结束了响应流，但没有标记回复已完成。",
  ],
  "invalid chat completion stream": ["invalid_stream", "事件流的结构与聊天回复格式不符。"],
  "mismatched stream metadata": ["mismatched_chunk", "事件流中的回复标识或模型不一致。"],
  "response is not a JSON object": ["non_object", "JSON 响应不是对象。"],
  "the first choice is not an object": ["invalid_choice", "首个候选回复不是对象。"],
  "the model endpoint did not return JSON": ["invalid_json", "响应正文无法解析为 JSON。"],
  "response has no choices": ["no_choices", "JSON 响应中没有候选回复。"],
  "the response contains no text content": ["no_text_content", "候选回复中没有文本字段。"],
};

export function invalidResponseMessage(status?: number, detail?: string): string {
  return `未能从模型响应${status === undefined ? "" : `（HTTP ${status}）`}取得完整回复。${responseIssues[detail ?? ""]?.[1] ?? "没有记录更具体的原因。"}`;
}

export function reviewFailureMessage(error: unknown): string {
  if (!isModelPortError(error)) return "模型请求失败：宿主未能完成请求。";
  switch (error.code) {
    case "http_error": {
      const status = error.httpStatus;
      if (status === 429)
        return rateLimitFailureMessage(
          error instanceof ProviderTransportError ? error.rateLimit : undefined,
        );
      const detail =
        status === 401 || status === 403
          ? "请检查 API 密钥是否有效，以及令牌是否有权调用该模型。"
          : status === 404 || status === 405
            ? "请检查 API Base URL 和模型名。地址需包含服务商要求的前缀（如 /v1），不要附加 /chat/completions。"
            : status !== undefined && status >= 500
              ? "模型服务或网关处理失败，请检查服务状态。"
              : "请检查模型名、请求配置和账户状态。";
      return `模型服务拒绝或无法完成请求（HTTP ${status ?? "未知"}）：${detail}`;
    }
    case "upstream_error":
      return upstreamFailureMessage(
        error.httpStatus,
        error instanceof ProviderUpstreamError ? error : undefined,
      );
    case "network_error":
    case "timeout": {
      const detail = error instanceof ProviderTransportError ? `（${error.message}）` : "";
      return error.code === "timeout"
        ? `模型连接或请求超时${detail}。`
        : error.httpStatus === undefined
          ? `模型请求未收到 HTTP 响应${detail}。`
          : `模型服务已返回 HTTP ${error.httpStatus}，但未能读取完整回复${detail}。`;
    }
    case "invalid_response":
      return invalidResponseMessage(
        error.httpStatus,
        error instanceof ProviderTransportError ? error.message : undefined,
      );
    case "empty_response":
      return "模型服务返回了空回复：请检查模型是否支持文本聊天。";
    case "invalid_endpoint":
    case "unsupported_config":
      return "模型请求配置无效或不受支持：请检查 API Base URL 与模型配置。";
    case "cancelled":
      return "模型请求已取消。";
    default:
      return "模型请求失败：宿主未能完成请求。";
  }
}
