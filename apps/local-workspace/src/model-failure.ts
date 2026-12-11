import { isModelPortError } from "@lorelum/judge-runtime";
import {
  ProviderReplyError,
  ProviderTransportError,
  ProviderUpstreamError,
} from "@lorelum/provider-openai-compatible";
import { modelFailureReasonMessage } from "./model-failure-reasons.js";

export function rateLimitFailureMessage(rateLimit?: ProviderTransportError["rateLimit"]): string {
  const reason = modelFailureReasonMessage(rateLimit?.reason);
  const detail = reason ? `上游报告：${reason}` : "上游限流原因未知，请查看服务商的请求日志。";
  let message = `模型服务返回 HTTP 429。${detail}`;
  if (rateLimit?.retryAfterSeconds !== undefined)
    message += ` 上游建议在 ${rateLimit.retryAfterSeconds} 秒后重试。`;
  if (rateLimit?.requestId) message += ` 上游请求 ID：${rateLimit.requestId}`;
  return message;
}

export function upstreamFailureMessage(status?: number, error?: ProviderUpstreamError): string {
  let message = `模型服务在响应正文中报告了错误${status === undefined ? "" : `（HTTP ${status}）`}。`;
  if (error?.upstreamCode) message += ` 上游错误码：${error.upstreamCode}。`;
  const reason = modelFailureReasonMessage(error?.reason);
  if (reason) message += ` 上游报告：${reason}`;
  if (!reason && !error?.upstreamCode) message += " 没有记录具体原因，请查看服务商的请求日志。";
  if (error?.requestId) message += ` 上游请求 ID：${error.requestId}`;
  return message;
}

export function invalidResponseMessage(status?: number, reason?: string): string {
  return `未能从模型响应${status === undefined ? "" : `（HTTP ${status}）`}取得完整回复。${modelFailureReasonMessage(reason) ?? "没有记录更具体的原因。"}`;
}

export function networkFailureMessage(status?: number, reason?: string): string {
  const message =
    status === undefined
      ? "模型请求未收到 HTTP 响应。"
      : `模型服务已返回 HTTP ${status}，但未能读取完整回复。`;
  return message + (modelFailureReasonMessage(reason) ?? "");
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
      return networkFailureMessage(
        error.httpStatus,
        error instanceof ProviderReplyError ? error.reason : undefined,
      );
    case "timeout":
      return "模型连接或请求超时。";
    case "invalid_response":
      return invalidResponseMessage(
        error.httpStatus,
        error instanceof ProviderReplyError ? error.reason : undefined,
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
