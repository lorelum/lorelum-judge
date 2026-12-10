# @lorelum/provider-openai-compatible

OpenAI Chat Completions text transport (non-streaming by default). It sends a request and
returns text plus whitelisted response facts; it never compiles a rubric,
parses verdict JSON, interprets a review, retries, switches models, or invents
decoding parameters.

It depends on `@lorelum/judge-protocol` and `@lorelum/judge-runtime`; it does
not depend on `@lorelum/judge`.

## Endpoint identity

`describeEndpoint(value)` validates a base URL and returns the normalized URL
and its `sha256:` identity.

- Only trailing slashes used for joining `/chat/completions` are removed.
  Scheme, host, port, and path remain part of the identity.
- User info, query strings, fragments, and whitespace are rejected, so a query
  token cannot enter identity or persistence.
- `createOpenAiCompatibleModel` takes the credential separately as `apiKey`;
  rotating it does not change endpoint or method identity.

## Transport

```ts
const model = createOpenAiCompatibleModel({
  endpoint: "https://api.example/v1",
  apiKey: process.env.MOCK_KEY,
  timeoutMs: 30_000,
});
```

`generate(request)` requires `request.config` with an explicit `model` and may
carry `temperature`, `topP`, `maxTokens`, and `seed`. Only set fields are sent,
mapped to `temperature`, `top_p`, `max_tokens`, and `seed`. Unknown fields,
tool calls, an empty model, or an out-of-range value fail before any HTTP call.

For a DeepSeek-compatible endpoint, set the **host adapter option**
`deepseekThinking: "disabled"` to send `thinking: { type: "disabled" }` on
every request from that instance, streaming or not. Omit the option to send
no `thinking` field, even for a DeepSeek model. To distinguish these modes in
measurement identity, use `DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION` for the
opt-in instance and `PROVIDER_ADAPTER_VERSION` otherwise.

Set the **host adapter option** `stream: true` to request `text/event-stream`
with `stream_options.include_usage`. There is still just one request and one
`generate` result. Only public `delta.content` is assembled; separate reasoning
fields and raw events are never returned. A finished choice followed by a
`[DONE]` event is required; EOF or a socket failure cannot publish partial
text. The provider's finish reason (including `length`) is preserved so the
caller can distinguish truncation from a normal stop. Cancellation and timeout
apply through the last event. If the endpoint returns a complete JSON reply,
the same request can consume it even if the content type is missing or wrong.
Both formats share a hard 4 MiB limit on the delivered response bytes; oversized
responses are cancelled without returning partial content. Redirects are refused.
An explicit error envelope is reported as `upstream_error` with the actual HTTP status.

The response returns `kind: "message"` with `content` and optional metadata
(`provider`, `model`, `responseId`, `finishReason`, `status`, `usage`). The
server-declared model is recorded, not treated as proof of remote internals.
HTTP errors, invalid JSON, empty content, timeout, cancellation, and network
failure are distinct `ProviderTransportError` codes (`http_error`,
`invalid_response`, `empty_response`, `timeout`, `cancelled`,
`network_error`). The class extends the
runtime `ModelPortError`, so callers can classify transport failures without
depending on this package. Error messages never
include the response body, headers, credential, or raw endpoint.
For HTTP 429, `ProviderTransportError.rateLimit` carries the upstream reason when identifiable, the `Retry-After` delay in seconds when supplied, and a recognized request ID for tracing.
