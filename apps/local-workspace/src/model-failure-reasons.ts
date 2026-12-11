import type {
  ProviderNetworkReason,
  ProviderRateLimit,
  ProviderResponseReason,
} from "@lorelum/provider-openai-compatible";

// This table is also the journal allowlist. Keep historical codes readable even
// when a newer adapter can distinguish narrower causes for the same failure.
const explanations = {
  requests: "请求频率已达上限。",
  tokens: "令牌（token）用量已达限流阈值。",
  quota: "配额受限，请核对该模型或项目的可用配额。",
  concurrency: "并发请求数已达上限。",
  capacity: "服务容量不足。",
  unexpected_format: "响应类型不是预期的 JSON 或事件流。",
  missing_body: "HTTP 响应没有正文。请核对服务商或网关的请求日志。",
  advertised_byte_limit:
    "响应头声明的正文长度超过 4 MiB，宿主未继续读取。请核对网关返回的 Content-Length。",
  response_byte_limit:
    "读取的响应正文超过 4 MiB，宿主已停止读取。该上限计入整个响应，不只计入可见文本；请核对服务商或网关的响应大小。",
  invalid_utf8: "响应正文不是有效的 UTF-8。请核对服务商或网关返回的正文编码。",
  invalid_json_event: "响应流中有无法解析的 JSON 事件。",
  unfinished_choice: "服务结束了响应流，但没有标记回复已完成。",
  invalid_stream: "事件流的结构与聊天回复格式不符。",
  missing_stream_choices: "响应流事件缺少候选回复数组（choices）。",
  mismatched_chunk: "事件流中的回复标识或模型不一致。",
  multiple_stream_choices: "响应流事件包含多个候选回复，本次请求只接受一个。",
  invalid_stream_choice: "响应流中的候选回复不是对象。",
  unexpected_choice_index: "响应流中的候选回复索引不是预期的 0。",
  choice_after_finish: "响应流在候选回复结束后又发送了候选回复。",
  invalid_finish_reason: "响应流中的结束原因（finish_reason）不是非空字符串。",
  invalid_delta: "响应流中的候选回复没有有效的增量对象（delta）。",
  invalid_delta_content: "响应流中的增量文本（delta.content）不是字符串。",
  non_object: "JSON 响应不是对象。",
  invalid_choice: "首个候选回复不是对象。",
  invalid_json: "响应正文无法解析为 JSON。",
  no_choices: "JSON 响应中没有候选回复。",
  no_text_content: "候选回复中没有文本字段。",
  endpoint_unreachable: "未能连接到模型服务。请检查网络和 API Base URL。",
  body_read_failed: "读取响应正文时连接出错。请核对服务商或网关的请求日志。",
  premature_eof: "响应流在结束标记 [DONE] 之前中断。请核对服务商或网关的请求日志。",
  ECONNRESET: "连接被重置（ECONNRESET）。",
  ECONNREFUSED: "连接被拒绝（ECONNREFUSED）。",
  ETIMEDOUT: "网络连接超时（ETIMEDOUT）。",
  ENOTFOUND: "域名解析失败（ENOTFOUND）。请检查域名和 DNS。",
  EAI_AGAIN: "域名解析暂时失败（EAI_AGAIN）。",
  UNKNOWN_CERTIFICATE_VERIFICATION_ERROR: "TLS 证书验证失败，请核对服务端证书。",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "TLS 证书链无法验证，请核对服务端证书链。",
  CERT_HAS_EXPIRED: "TLS 证书已过期。",
  UND_ERR_SOCKET: "网络套接字发生错误。",
  UND_ERR_CONNECT_TIMEOUT: "建立连接超时。",
  UND_ERR_HEADERS_TIMEOUT: "等待响应头超时。",
  UND_ERR_BODY_TIMEOUT: "读取响应正文超时。",
} satisfies Record<
  | ProviderResponseReason
  | ProviderNetworkReason
  | NonNullable<ProviderRateLimit["reason"]>
  | "unexpected_format",
  string
>;

export function modelFailureReasonMessage(reason?: string): string | undefined {
  return reason !== undefined && Object.hasOwn(explanations, reason)
    ? explanations[reason as keyof typeof explanations]
    : undefined;
}
