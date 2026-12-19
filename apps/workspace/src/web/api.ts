import type {
  ModelReasoningEffort,
  ModelThinkingMode,
  ModelWireApi,
  ReviewTier,
} from "@judge/core";
import type {
  GitHubAuthSource,
  ModelHealthCheckReport,
  PublicWorkspaceState,
  SanitizedRunRecord,
} from "../server/state.js";

export type {
  GitHubAuthSource,
  ModelHealthCheckReport,
  ModelReasoningEffort,
  ModelThinkingMode,
  ModelWireApi,
  PublicWorkspaceState,
  ReviewTier,
  SanitizedRunRecord,
};

export interface BootstrapPayload {
  readonly csrfToken: string;
  readonly state: PublicWorkspaceState;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

let cachedCsrfToken = "";

export function setCsrfToken(token: string): void {
  cachedCsrfToken = token;
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  allowCsrfRefresh = true,
): Promise<T> {
  if (!cachedCsrfToken && allowCsrfRefresh && url !== "/api/bootstrap") {
    await fetchBootstrap();
  }
  const headers = new Headers(init.headers);
  if (cachedCsrfToken) headers.set("x-csrf-token", cachedCsrfToken);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // 若本地服务重启导致页面持有的内存 CSRF 令牌过期，同源页面静默刷新一次 bootstrap 后重试，避免用户手动刷新
    if (
      allowCsrfRefresh &&
      res.status === 403 &&
      data.code === "invalid_csrf" &&
      url !== "/api/bootstrap"
    ) {
      await fetchBootstrap();
      return requestJson<T>(url, init, false);
    }
    throw new ApiRequestError(
      res.status,
      typeof data.code === "string" ? data.code : "http_error",
      typeof data.error === "string" ? data.error : `请求失败（HTTP ${res.status}）`,
      typeof data.retryAfterSeconds === "number" ? data.retryAfterSeconds : undefined,
    );
  }
  return data as T;
}

export async function fetchBootstrap(): Promise<BootstrapPayload> {
  const payload = await requestJson<BootstrapPayload>("/api/bootstrap", {}, false);
  cachedCsrfToken = payload.csrfToken;
  return payload;
}

export async function saveModelSettings(input: {
  endpoint: string;
  model: string;
  wireApi: ModelWireApi;
  thinkingMode: ModelThinkingMode;
  reasoningEffort?: ModelReasoningEffort;
  apiKey?: string;
  clearApiKey?: boolean;
}): Promise<{ ok: true; state: PublicWorkspaceState }> {
  return requestJson("/api/settings/model", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function saveGitHubSettings(input: {
  source: GitHubAuthSource;
  token?: string;
}): Promise<{ ok: true; state: PublicWorkspaceState }> {
  return requestJson("/api/settings/github", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function sendMessage(
  text: string,
  tier: ReviewTier,
): Promise<{
  kind: "review" | "follow_up";
  runId?: string;
  reply?: string;
  state: PublicWorkspaceState;
}> {
  return requestJson("/api/messages", {
    method: "POST",
    body: JSON.stringify({ text, tier }),
  });
}

export async function stopCurrentRun(): Promise<{ stopped: boolean; state: PublicWorkspaceState }> {
  return requestJson("/api/review/stop", { method: "POST", body: "{}" });
}

export async function resumeInterruptedRun(input: {
  runId?: string;
  tier?: ReviewTier;
}): Promise<{ runId: string; state: PublicWorkspaceState }> {
  return requestJson("/api/review/resume", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function runHealthCheck(): Promise<{
  report: ModelHealthCheckReport;
  state: PublicWorkspaceState;
}> {
  return requestJson("/api/diagnostics/health", { method: "POST", body: "{}" });
}

export async function fetchRecentRuns(): Promise<{
  runs: readonly SanitizedRunRecord[];
  journalUnavailable: boolean;
}> {
  return requestJson("/api/runs", { method: "GET" });
}

const PR_DETECT_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i;

export function detectPrTag(text: string): string | null {
  const m = text.match(PR_DETECT_RE);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return `${m[1]}/${m[2]}#${m[3]}`;
}
