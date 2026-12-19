import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  callOpenAiModel,
  type ModelCallOptions,
  ModelClientError,
  type ThemeFailureInfo,
} from "@judge/core";
import type {
  HealthLightItem,
  HealthLightStatus,
  ModelHealthCheckReport,
  SanitizedRunRecord,
  WorkspaceStateStore,
} from "./state.js";

export type { HealthLightItem, HealthLightStatus, ModelHealthCheckReport, SanitizedRunRecord };

const MAX_RECENT_RUNS = 20;

export function defaultJournalPath(): string {
  return join(homedir(), ".lorelum-judge", "recent-runs.json");
}

export function defaultPrefsPath(): string {
  return join(homedir(), ".lorelum-judge", "workspace-prefs.json");
}

export function defaultCsrfTokenPath(): string {
  return join(homedir(), ".lorelum-judge", "workspace-csrf.token");
}

/**
 * 读取或生成本机专属随机 CSRF 令牌（仅限 0o600 本机文件，不跨源暴露），
 * 避免本地工作区重启后把已打开标签页全部踢成 invalid_csrf；目录不可写时静默退回进程内存随机令牌。
 */
export function loadOrCreateLocalCsrfToken(filePath: string): string {
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, "utf8").trim();
      if (/^[a-f0-9]{48,128}$/i.test(existing)) {
        return existing;
      }
    }
  } catch {
    /* 读取失败时生成新的随机令牌 */
  }
  const token = randomBytes(24).toString("hex");
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, token, { encoding: "utf8", mode: 0o600 });
  } catch {
    /* 写盘失败安静隔离，继续使用内存随机令牌 */
  }
  return token;
}

/** 仅保存非敏感界面偏好，绝不写入 apiKey 或手动 GitHub Token */
export interface PersistedWorkspacePrefs {
  readonly endpoint?: string;
  readonly model?: string;
  readonly wireApi?: import("@judge/core").ModelWireApi;
  readonly thinkingMode?: import("@judge/core").ModelThinkingMode;
  readonly reasoningEffort?: import("@judge/core").ModelReasoningEffort;
  readonly githubSource?: "none" | "gh-cli";
}

export function loadWorkspacePrefs(filePath: string): PersistedWorkspacePrefs {
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const endpoint =
      typeof parsed.endpoint === "string" && parsed.endpoint.trim()
        ? parsed.endpoint.trim()
        : undefined;
    const model =
      typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : undefined;
    const wireApi =
      parsed.wireApi === "responses" || parsed.wireApi === "chat_completions"
        ? parsed.wireApi
        : undefined;
    const thinkingMode =
      parsed.thinkingMode === "disabled" || parsed.thinkingMode === "default"
        ? parsed.thinkingMode
        : undefined;
    const validEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
    const reasoningEffort =
      typeof parsed.reasoningEffort === "string" && validEfforts.has(parsed.reasoningEffort)
        ? (parsed.reasoningEffort as import("@judge/core").ModelReasoningEffort)
        : undefined;
    const githubSource =
      parsed.githubSource === "gh-cli" || parsed.githubSource === "none"
        ? parsed.githubSource
        : undefined;
    return {
      ...(endpoint ? { endpoint } : {}),
      ...(model ? { model } : {}),
      ...(wireApi ? { wireApi } : {}),
      ...(thinkingMode ? { thinkingMode } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(githubSource ? { githubSource } : {}),
    };
  } catch {
    return {};
  }
}

export function saveWorkspacePrefsBestEffort(
  filePath: string,
  prefs: PersistedWorkspacePrefs,
): void {
  try {
    // 白名单投影，彻底杜绝任何敏感字段落盘
    const safePayload: PersistedWorkspacePrefs = {
      ...(prefs.endpoint ? { endpoint: prefs.endpoint } : {}),
      ...(prefs.model ? { model: prefs.model } : {}),
      ...(prefs.wireApi ? { wireApi: prefs.wireApi } : {}),
      ...(prefs.thinkingMode ? { thinkingMode: prefs.thinkingMode } : {}),
      ...(prefs.reasoningEffort ? { reasoningEffort: prefs.reasoningEffort } : {}),
      ...(prefs.githubSource ? { githubSource: prefs.githubSource } : {}),
    };
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, JSON.stringify(safePayload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    /* 辅助偏好写盘失败安静隔离，绝不阻断主流程 */
  }
}

function formatRunCopyableText(record: Omit<SanitizedRunRecord, "copyableText">): string {
  const lines = [
    `运行 ID：${record.runId}`,
    `PR：#${record.prNumber} ${record.prTitle}`,
    `链接：${record.pullUrl}`,
    `版本范围：${record.shortRange}（档位：${record.tier === "standard" ? "标准审查" : "快速速览"}）`,
    `模型：${record.model}（协议：${record.wireApi}，思考：${record.thinkingMode}）`,
    `接收方：${record.endpoint}`,
    `结果状态：${record.badge} · 发现 ${record.issueCount} 项 · 采集 ${record.collectedPaths}/${record.totalChangedPaths} · 已审 ${record.reviewedPaths}/${record.totalChangedPaths}`,
    `耗时：${(record.durationMs / 1000).toFixed(1)} 秒（GitHub 请求 ${record.githubRequestCount} 次，模型请求 ${record.modelRequestCount} 次）`,
  ];
  if (record.failure) {
    lines.push(
      `失败详情：code=${record.failure.code}, stage=${record.failure.stage}${
        record.failure.httpStatus !== undefined ? `, http=${record.failure.httpStatus}` : ""
      }${record.failure.upstreamCode ? `, upstream=${record.failure.upstreamCode}` : ""}${
        record.failure.retryAfterSeconds !== undefined
          ? `, retryAfter=${record.failure.retryAfterSeconds}s`
          : ""
      }${record.failure.requestId ? `, requestId=${record.failure.requestId}` : ""}`,
    );
    if (record.failure.sanitizedReasons && record.failure.sanitizedReasons.length > 0) {
      lines.push(`校验原因：${record.failure.sanitizedReasons.join("；")}`);
    }
  }
  return lines.join("\n");
}

/**
 * 最近 20 条脱敏运行记录存储。
 * 严格隔离磁盘读写异常：任何读写失败仅标记 unavailable 并保留内存列表，绝不阻断主审查。
 */
export class RunJournalStore {
  private readonly filePath: string;
  private records: SanitizedRunRecord[] = [];
  private unavailable = false;

  constructor(filePath: string = defaultJournalPath()) {
    this.filePath = filePath;
    this.loadBestEffort();
  }

  isUnavailable(): boolean {
    return this.unavailable;
  }

  list(): readonly SanitizedRunRecord[] {
    return [...this.records];
  }

  recordRun(input: Omit<SanitizedRunRecord, "copyableText">): SanitizedRunRecord {
    const full: SanitizedRunRecord = {
      ...input,
      copyableText: formatRunCopyableText(input),
    };
    this.records = [full, ...this.records.filter((r) => r.runId !== full.runId)].slice(
      0,
      MAX_RECENT_RUNS,
    );
    this.persistBestEffort();
    return full;
  }

  private loadBestEffort(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.records = parsed
          .filter(
            (item): item is SanitizedRunRecord =>
              typeof item === "object" &&
              item !== null &&
              typeof item.runId === "string" &&
              typeof item.prTitle === "string",
          )
          .slice(0, MAX_RECENT_RUNS);
      }
    } catch {
      this.unavailable = true;
    }
  }

  private persistBestEffort(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(this.filePath, JSON.stringify(this.records, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      this.unavailable = false;
    } catch {
      this.unavailable = true;
    }
  }
}

export function toSanitizedFailure(
  failure: ThemeFailureInfo | undefined,
): SanitizedRunRecord["failure"] | undefined {
  if (!failure) return undefined;
  return {
    code: failure.code,
    stage: failure.stage,
    ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
    ...(failure.upstreamCode ? { upstreamCode: failure.upstreamCode } : {}),
    ...(failure.requestId ? { requestId: failure.requestId } : {}),
    ...(failure.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: failure.retryAfterSeconds }
      : {}),
    ...(failure.sanitizedReasons && failure.sanitizedReasons.length > 0
      ? { sanitizedReasons: failure.sanitizedReasons }
      : {}),
  };
}

/**
 * 一键三灯模型体检：严格使用当前实际配置的模型、协议与思考模式，
 * 发送内置极简验证请求（绝不发送用户对话、PR 或本机文件），不向前端裸贴样例源码。
 */
export async function runModelHealthCheck(
  store: WorkspaceStateStore,
  options: { readonly fetch?: ModelCallOptions["fetch"]; readonly timeoutMs?: number } = {},
): Promise<ModelHealthCheckReport> {
  const { identity, apiKey } = store.getModelCredentials();
  const checkedAt = store.getNow();

  if (!identity) {
    return {
      ok: false,
      checkedAt,
      model: "",
      endpoint: "",
      wireApi: "chat_completions",
      thinkingMode: "default",
      lights: {
        auth: { status: "fail", summary: "尚未配置模型端点与名称" },
        stream: { status: "skipped", summary: "未执行" },
        structured: { status: "skipped", summary: "未执行" },
      },
      errorCode: "invalid_config",
    };
  }

  const cooldown = store.getCooldownInfo(identity.endpoint);
  if (cooldown.remainingSeconds > 0) {
    return {
      ok: false,
      checkedAt,
      model: identity.model,
      endpoint: identity.endpoint,
      wireApi: identity.wireApi,
      thinkingMode: identity.thinkingMode,
      ...(identity.reasoningEffort ? { reasoningEffort: identity.reasoningEffort } : {}),
      lights: {
        auth: {
          status: "fail",
          summary: `该接收方处于限流冷却期，还需等待 ${cooldown.remainingSeconds} 秒`,
        },
        stream: { status: "skipped", summary: "未发送请求" },
        structured: { status: "skipped", summary: "未发送请求" },
      },
      errorCode: "rate_limited",
    };
  }

  let headersOk = false;
  let headersDurationMs: number | undefined;
  const startedAt = Date.now();

  try {
    const result = await callOpenAiModel({
      endpoint: identity.endpoint,
      model: identity.model,
      wireApi: identity.wireApi,
      ...(apiKey ? { apiKey } : {}),
      thinkingMode: identity.thinkingMode,
      ...(identity.reasoningEffort ? { reasoningEffort: identity.reasoningEffort } : {}),
      idleTimeoutMs: 45_000,
      timeoutMs: options.timeoutMs ?? 60_000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      messages: [
        { role: "system", content: '只返回严格 JSON：{"ok":true,"note":"一句简短中文"}' },
        { role: "user", content: "请确认连接、流式传输与 JSON 输出正常。" },
      ],
      onHeartbeat: (hb) => {
        if (hb.kind === "headers" && hb.httpStatus === 200) {
          headersOk = true;
          headersDurationMs = Math.max(0, Date.now() - startedAt);
        }
      },
    });

    let jsonOk = false;
    try {
      const cleaned = result.content.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
      const parsed = JSON.parse(cleaned);
      jsonOk = typeof parsed === "object" && parsed !== null && parsed.ok === true;
    } catch {
      jsonOk = false;
    }

    const authMs = result.firstHeaderMs ?? headersDurationMs ?? result.durationMs;
    return {
      ok: jsonOk,
      checkedAt,
      model: identity.model,
      endpoint: identity.endpoint,
      wireApi: identity.wireApi,
      thinkingMode: identity.thinkingMode,
      ...(identity.reasoningEffort ? { reasoningEffort: identity.reasoningEffort } : {}),
      lights: {
        auth: {
          status: "pass",
          summary: `通过（${(authMs / 1000).toFixed(1)} 秒收到 HTTP ${result.httpStatus}）`,
          durationMs: authMs,
        },
        stream: {
          status: "pass",
          summary: `通过（${result.format}，${(result.durationMs / 1000).toFixed(1)} 秒完整接收）`,
          durationMs: result.durationMs,
        },
        structured: jsonOk
          ? { status: "pass", summary: "通过（可稳定解析有效结构化结果）" }
          : { status: "fail", summary: "未通过（返回正文不是预期的结构化 JSON）" },
      },
      ...(result.requestId ? { requestId: result.requestId } : {}),
      ...(!jsonOk ? { errorCode: "invalid_json" } : {}),
    };
  } catch (error) {
    if (error instanceof ModelClientError) {
      if (error.code === "rate_limited" && error.retryAfterSeconds && error.retryAfterSeconds > 0) {
        store.setRecipientCooldown(identity.endpoint, error.retryAfterSeconds);
      }
      const authPassed = headersOk && error.stage !== "connect" && error.stage !== "headers";
      return {
        ok: false,
        checkedAt,
        model: identity.model,
        endpoint: identity.endpoint,
        wireApi: identity.wireApi,
        thinkingMode: identity.thinkingMode,
        ...(identity.reasoningEffort ? { reasoningEffort: identity.reasoningEffort } : {}),
        lights: {
          auth: authPassed
            ? {
                status: "pass",
                summary: `通过（${((headersDurationMs ?? 0) / 1000).toFixed(1)} 秒收到 HTTP 200）`,
                ...(headersDurationMs !== undefined ? { durationMs: headersDurationMs } : {}),
              }
            : { status: "fail", summary: error.message },
          stream: authPassed
            ? { status: "fail", summary: error.message }
            : { status: "skipped", summary: "未进入流式阶段" },
          structured: { status: "skipped", summary: "未进入校验阶段" },
        },
        ...(error.requestId ? { requestId: error.requestId } : {}),
        errorCode: error.code,
      };
    }

    return {
      ok: false,
      checkedAt,
      model: identity.model,
      endpoint: identity.endpoint,
      wireApi: identity.wireApi,
      thinkingMode: identity.thinkingMode,
      ...(identity.reasoningEffort ? { reasoningEffort: identity.reasoningEffort } : {}),
      lights: {
        auth: { status: "fail", summary: "连接模型服务时发生未知错误" },
        stream: { status: "skipped", summary: "未执行" },
        structured: { status: "skipped", summary: "未执行" },
      },
      errorCode: "network_error",
    };
  }
}
