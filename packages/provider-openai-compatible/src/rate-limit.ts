import { isRecord } from "./type-guards.js";

export interface ProviderRateLimit {
  readonly reason?: "requests" | "tokens" | "quota" | "concurrency" | "capacity";
  readonly retryAfterSeconds?: number;
  readonly requestId?: string;
}

type Reason = NonNullable<ProviderRateLimit["reason"]>;

// Match *specific* machine fields, not generic 429 codes such as rate_limit_exceeded.
const codes: ReadonlyArray<readonly [Reason, RegExp]> = [
  [
    "quota",
    /^(?:insufficient_quota|quota_exceeded|billing_hard_limit_reached|budget_exceeded|insufficient_balance)$/i,
  ],
  [
    "requests",
    /^(?:requests|rpm|rpd|(?:requests?(?:_per_(?:minute|day))?|rpm|rpd)(?:_rate)?_limit_exceeded)$/i,
  ],
  [
    "tokens",
    /^(?:tokens|tpm|tpd|(?:tokens?(?:_per_(?:minute|day))?|tpm|tpd)(?:_rate)?_limit_exceeded)$/i,
  ],
  [
    "concurrency",
    /^(?:concurrency_limit_exceeded|concurrent_requests?_limit_exceeded|max_parallel_requests(?:_exceeded)?|too_many_(?:concurrent|parallel)_requests)$/i,
  ],
  [
    "capacity",
    /^(?:capacity_exceeded|insufficient_capacity|(?:engine|model|server)_overloaded|overloaded_error)$/i,
  ],
];

// These are statements of a limiting dimension. Bare mentions (e.g. a gateway's
// dump of both configured TPM and RPM) do not say which limit caused the failure.
function metricLimit(metric: string, units: string): RegExp {
  return new RegExp(
    `\\b(?:rate limit (?:reached|exceeded)[^\\r\\n]{0,512}?\\bon |limit type:\\s*|rate limit (?:reached|exceeded):\\s*)${metric}\\b` +
      `|\\b${metric}[ _-]+limit(?: has been| was| is)?[ _-]+(?:reached|exceeded)\\b` +
      `|\\b(?:exceeded|reached|over)(?: the| your| its)? ${metric}(?:[ _-]+limit)?\\b` +
      `|\\btoo many ${units} per (?:min(?:ute)?|day)\\b`,
    "i",
  );
}

const messages: ReadonlyArray<readonly [Reason, RegExp]> = [
  [
    "quota",
    /\b(?:insufficient (?:quota|balance|credits)|exceeded (?:your |the )?(?:current )?(?:quota|budget)|(?:quota|budget) (?:has been |is )?(?:exceeded|exhausted)|billing hard limit (?:reached|exceeded))\b/i,
  ],
  [
    "requests",
    metricLimit("(?:requests? per (?:min(?:ute)?|day)|rpm|rpd|(?:request|call) rate)", "requests"),
  ],
  ["tokens", metricLimit("(?:tokens? per (?:min(?:ute)?|day)|tpm|tpd|token rate)", "tokens")],
  [
    "concurrency",
    /\b(?:too many (?:concurrent|parallel) requests|(?:concurrency|(?:concurrent|parallel) requests?)[ _-]+limit (?:exceeded|reached)|max(?:imum)?[ _-]+(?:concurrent|parallel)[ _-]+requests?(?:[ _-]+limit)?[ _-]+(?:exceeded|reached))\b/i,
  ],
  [
    "capacity",
    /\b(?:insufficient capacity|(?:model|server|engine|deployment) (?:is (?:currently )?)?(?:overloaded|at capacity)|no deployments? available|no (?:healthy|available) deployments?|capacity (?:is )?(?:exceeded|exhausted))\b/i,
  ],
];

function messageReason(value: unknown): Reason | undefined {
  if (typeof value !== "string" || value.length > 8192) return undefined;
  // LiteLLM's combined limiter label does not identify which counter tripped.
  const message = value.replace(/\b(?:tpm\s*[/&]\s*rpm|rpm\s*[/&]\s*tpm)\b/gi, "");
  let reason: Reason | undefined;
  for (const [candidate, pattern] of messages) {
    if (!pattern.test(message)) continue;
    if (reason !== undefined) return undefined;
    reason = candidate;
  }
  return reason;
}

function classify(text: string, contentType: string | null): Reason | undefined {
  if ((!contentType || /^text\/plain\b/i.test(contentType)) && !/^\s*[[{"\]]/.test(text)) {
    return messageReason(text);
  }
  const payload: unknown = JSON.parse(text);
  if (!isRecord(payload)) return undefined;
  return rateLimitReason(payload.error ?? payload);
}

export function rateLimitReason(error: unknown): Reason | undefined {
  if (!isRecord(error)) return messageReason(error);
  let dimension: Reason | undefined;
  for (const field of [error.code, error.type]) {
    if (typeof field !== "string" || field.length > 64) continue;
    for (const [reason, pattern] of codes) {
      if (!pattern.test(field)) continue;
      if (dimension !== undefined && reason !== dimension) return undefined;
      dimension = reason;
    }
  }
  const message = messageReason(error.message);
  return dimension !== undefined && message !== undefined && dimension !== message
    ? undefined
    : (dimension ?? message);
}

// Bound decoded bytes and elapsed time independently of the inference timeout.
// A diagnostic body is optional; it must never replace the known HTTP failure.
async function bodyReason(response: Response, signal: AbortSignal): Promise<Reason | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  let interrupted = false;
  const cancel = () => {
    interrupted = true;
    void reader.cancel().catch(() => {});
  };
  const timeoutMs = 250;
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(cancel, timeoutMs);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    while (!signal.aborted && !interrupted && performance.now() < deadline) {
      const part = await reader.read();
      if (interrupted || signal.aborted) return undefined;
      if (part.done) return classify(text + decoder.decode(), response.headers.get("content-type"));
      bytes += part.value.byteLength;
      if (bytes > 8192) return undefined;
      text += decoder.decode(part.value, { stream: true });
    }
    return undefined;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function retryAfter(value: string | null): number | undefined {
  if (!value || value.length > 40) return undefined;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // Date.parse alone accepts non-HTTP values such as "-1" or "0.5" as dates.
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toUTCString() !== value) return undefined;
  return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
}

export function safeRequestId(id: unknown, apiKey: string | undefined): string | undefined {
  if (typeof id !== "string" || !id || id.length > 128 || (apiKey && id.includes(apiKey)))
    return undefined;
  // Only known request-ID forms, never an arbitrary token-shaped string.
  const format =
    /^(?:(?:req|request)[_-][a-f0-9]+(?:-[a-f0-9]+)*|[a-f0-9]{16,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
  return format.test(id) ? id : undefined;
}

export function requestId(headers: Headers, apiKey: string | undefined): string | undefined {
  for (const header of ["x-request-id", "request-id", "x-litellm-call-id", "apim-request-id"]) {
    const id = safeRequestId(headers.get(header), apiKey);
    if (id) return id;
  }
  return undefined;
}

export async function readRateLimit(
  response: Response,
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<ProviderRateLimit | undefined> {
  const retryAfterSeconds = retryAfter(response.headers.get("retry-after"));
  const id = requestId(response.headers, apiKey);
  // Locked/errored streams, invalid encoding and malformed JSON are all optional evidence.
  const reason = await bodyReason(response, signal).catch(() => undefined);
  if (reason === undefined && retryAfterSeconds === undefined && id === undefined) return undefined;
  return {
    ...(reason === undefined ? {} : { reason }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    ...(id === undefined ? {} : { requestId: id }),
  };
}
