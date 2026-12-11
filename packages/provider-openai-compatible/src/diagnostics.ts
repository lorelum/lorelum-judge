const providerFailures = {
  unsupported_config: "local",
  invalid_endpoint: "local",
  cancelled: "cancelled",
  http_error: "transport",
  upstream_error: "transport",
  timeout: "transport",
  network_error: "transport",
  empty_response: "transport",
  invalid_response: "transport",
} as const;

export type ProviderErrorCode = keyof typeof providerFailures;

export function isProviderErrorCode(code: unknown): code is ProviderErrorCode {
  return typeof code === "string" && Object.hasOwn(providerFailures, code);
}

export function isProviderTransportFailure(code: string): boolean {
  return isProviderErrorCode(code) && providerFailures[code] === "transport";
}

const upstreamCodes: Readonly<Record<string, true>> = {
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

export function isSafeUpstreamCode(code: unknown): code is string {
  return typeof code === "string" && Object.hasOwn(upstreamCodes, code);
}

const requestIdPattern =
  /^(?:(?:req|request)[_-][a-f0-9]+(?:-[a-f0-9]+)*|[a-f0-9]{16,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

export function isSafeRequestId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 128 && requestIdPattern.test(id);
}
