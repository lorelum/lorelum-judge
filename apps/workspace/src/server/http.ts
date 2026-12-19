import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import {
  type ModelCallOptions,
  ModelClientError,
  type ModelReasoningEffort,
  type ModelThinkingMode,
  type ModelWireApi,
  normalizeModelEndpoint,
  type ReviewTier,
} from "@judge/core";
import {
  loadWorkspacePrefs,
  RunJournalStore,
  runModelHealthCheck,
  saveWorkspacePrefsBestEffort,
} from "./diagnostics.js";
import { ReviewRunner, RunnerHttpError } from "./runner.js";
import { type GitHubAuthSource, WorkspaceStateStore } from "./state.js";

export interface WorkspaceServerOptions {
  /** 默认 0（由系统分配空闲端口），严格只允许绑定 127.0.0.1 */
  readonly port?: number;
  readonly journalPath?: string;
  /** 可选：非敏感模型/GitHub 偏好落盘路径（绝不存 API Key 或手动 Token） */
  readonly prefsPath?: string;
  /** 可选：自定义本机 CSRF 令牌（默认每次启动随机生成 192-bit 令牌） */
  readonly csrfToken?: string;
  readonly staticDir?: string;
  readonly now?: () => number;
  readonly modelFetch?: ModelCallOptions["fetch"];
  readonly githubFetch?: typeof globalThis.fetch;
  readonly resolveGhToken?: () => string | undefined;
  readonly heartbeatThrottleMs?: number;
  readonly themeTimeoutMs?: number;
  readonly themeIdleTimeoutMs?: number;
  readonly maxThemeChars?: number;
}

export interface RunningWorkspaceServer {
  readonly url: string;
  readonly port: number;
  readonly csrfToken: string;
  readonly store: WorkspaceStateStore;
  readonly journal: RunJournalStore;
  stop(): void;
}

const VALID_EFFORTS = new Set<ModelReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function constantTimeTokenMatch(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader: string | null, port: number): boolean {
  if (!hostHeader) return false;
  const lower = hostHeader.trim().toLowerCase();
  return lower === `127.0.0.1:${port}` || lower === `localhost:${port}`;
}

function isAllowedOrigin(originHeader: string | null, port: number): boolean {
  if (!originHeader) return true;
  const lower = originHeader.trim().toLowerCase();
  return lower === `http://127.0.0.1:${port}` || lower === `http://localhost:${port}`;
}

function isAllowedFetchSite(secFetchSite: string | null): boolean {
  if (!secFetchSite) return true;
  const lower = secFetchSite.trim().toLowerCase();
  return lower === "same-origin" || lower === "none";
}

async function readJsonBody(req: Request, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const raw = await req.text();
  if (raw.length > maxBytes) {
    throw new RunnerHttpError(413, "payload_too_large", "请求体过大。");
  }
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RunnerHttpError(400, "invalid_json", "请求体不是合法 JSON。");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RunnerHttpError(400, "invalid_json", "请求体根节点必须是 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
}

/**
 * 启动仅监听 127.0.0.1 loopback 的本机工作区 HTTP + SSE 服务。
 * 安全边界：
 * - 强制校验 Host / Origin / Sec-Fetch-Site（防 DNS 重绑定与跨站调用）；
 * - 全部状态变更与敏感诊断读取均强制校验随机生成的 X-CSRF-Token；
 * - API Key 与 GitHub Token 仅驻留内存，绝不落盘、绝不出现在响应或 SSE 快照中。
 */
export function startWorkspaceServer(options: WorkspaceServerOptions = {}): RunningWorkspaceServer {
  const store = new WorkspaceStateStore(options.now);
  const journal = new RunJournalStore(options.journalPath);

  // 若启用了非敏感偏好路径，启动时自动恢复上次选择的端点/模型/协议/思考模式与 gh 方式（绝不含密钥）
  if (options.prefsPath) {
    const saved = loadWorkspacePrefs(options.prefsPath);
    if (saved.endpoint && saved.model) {
      try {
        store.setModelConfig({
          endpoint: normalizeModelEndpoint(saved.endpoint),
          model: saved.model,
          wireApi: saved.wireApi ?? "chat_completions",
          thinkingMode: saved.thinkingMode ?? "default",
          ...(saved.reasoningEffort ? { reasoningEffort: saved.reasoningEffort } : {}),
        });
      } catch {
        /* 忽略损坏的旧偏好 */
      }
    }
    if (saved.githubSource) {
      store.setGitHubAuth(saved.githubSource);
    }
  }

  const persistCurrentPrefs = () => {
    if (!options.prefsPath) return;
    const snap = store.getPublicSnapshot();
    saveWorkspacePrefsBestEffort(options.prefsPath, {
      ...(snap.model.configured
        ? {
            endpoint: snap.model.endpoint,
            model: snap.model.model,
            wireApi: snap.model.wireApi,
            thinkingMode: snap.model.thinkingMode,
            ...(snap.model.reasoningEffort ? { reasoningEffort: snap.model.reasoningEffort } : {}),
          }
        : {}),
      githubSource: snap.github.source === "gh-cli" ? "gh-cli" : "none",
    });
  };
  const runner = new ReviewRunner({
    store,
    journal,
    ...(options.modelFetch ? { modelFetch: options.modelFetch } : {}),
    ...(options.githubFetch ? { githubFetch: options.githubFetch } : {}),
    ...(options.resolveGhToken ? { resolveGhToken: options.resolveGhToken } : {}),
    ...(options.heartbeatThrottleMs !== undefined
      ? { heartbeatThrottleMs: options.heartbeatThrottleMs }
      : {}),
    ...(options.themeTimeoutMs !== undefined ? { themeTimeoutMs: options.themeTimeoutMs } : {}),
    ...(options.themeIdleTimeoutMs !== undefined
      ? { themeIdleTimeoutMs: options.themeIdleTimeoutMs }
      : {}),
    ...(options.maxThemeChars !== undefined ? { maxThemeChars: options.maxThemeChars } : {}),
  });

  const csrfToken =
    options.csrfToken && options.csrfToken.length >= 32
      ? options.csrfToken
      : randomBytes(24).toString("hex");
  const sseClients = new Set<() => void>();
  const resolvedStaticDir = options.staticDir ? resolve(options.staticDir) : undefined;
  let boundPort = options.port ?? 0;

  const verifySameOriginBoundary = (req: Request, requireCsrf: boolean): Response | null => {
    if (!isAllowedHost(req.headers.get("host"), boundPort)) {
      return jsonResponse({ error: "拒绝非法 Host 请求头。", code: "forbidden_host" }, 403);
    }
    if (!isAllowedOrigin(req.headers.get("origin"), boundPort)) {
      return jsonResponse({ error: "拒绝跨源 Origin 请求。", code: "forbidden_origin" }, 403);
    }
    if (!isAllowedFetchSite(req.headers.get("sec-fetch-site"))) {
      return jsonResponse(
        { error: "拒绝跨站上下文请求（Sec-Fetch-Site）。", code: "forbidden_fetch_site" },
        403,
      );
    }
    if (requireCsrf && !constantTimeTokenMatch(csrfToken, req.headers.get("x-csrf-token"))) {
      return jsonResponse({ error: "缺少或无效的 X-CSRF-Token。", code: "invalid_csrf" }, 403);
    }
    return null;
  };

  const handleStaticFile = (pathname: string): Response => {
    if (!resolvedStaticDir || !existsSync(resolvedStaticDir)) {
      return new Response(
        "<!doctype html><meta charset='utf-8'><title>Lorelum Judge</title><p>Lorelum Judge 本机工作区服务已就绪（前端界面将在阶段 6 挂载）。</p>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }

    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = resolve(resolvedStaticDir, relPath);
    const inRoot =
      candidate === resolvedStaticDir || candidate.startsWith(`${resolvedStaticDir}${sep}`);
    if (!inRoot) return new Response("Forbidden", { status: 403 });

    let filePath = candidate;
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      if (relPath.startsWith("assets/")) {
        return new Response("Not Found", { status: 404 });
      }
      filePath = resolve(resolvedStaticDir, "index.html");
    }
    if (!existsSync(filePath)) return new Response("Not Found", { status: 404 });

    const ext = extname(filePath).toLowerCase();
    const mime = CONTENT_TYPE_BY_EXT[ext] ?? "application/octet-stream";
    const cacheControl =
      ext === ".html"
        ? "no-store"
        : relPath.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache";
    return new Response(Bun.file(filePath), {
      status: 200,
      headers: {
        "content-type": mime,
        "cache-control": cacheControl,
        "x-content-type-options": "nosniff",
      },
    });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 120,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const { pathname } = url;

      if (!pathname.startsWith("/api/")) {
        if (!isAllowedHost(req.headers.get("host"), boundPort)) {
          return new Response("Forbidden", { status: 403 });
        }
        return handleStaticFile(pathname);
      }

      try {
        // 1. 引导快照（同源可读，返回 csrfToken 与纯白名单公开状态，绝不含密钥）
        if (pathname === "/api/bootstrap" && req.method === "GET") {
          const denied = verifySameOriginBoundary(req, false);
          if (denied) return denied;
          return jsonResponse({ csrfToken, state: store.getPublicSnapshot() });
        }

        // 2. 实时状态 SSE 流（同源校验，每 15 秒发保活注释；关闭单连接超时防止长任务在 120s 被切断）
        if (pathname === "/api/events" && req.method === "GET") {
          const denied = verifySameOriginBoundary(req, false);
          if (denied) return denied;
          srv.timeout(req, 0);

          const encoder = new TextEncoder();
          let cleanup: (() => void) | undefined;
          let flushDirty: (() => void) | undefined;

          const stream = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                let closed = false;
                let dirty = false;
                let retryTimer: ReturnType<typeof setTimeout> | undefined;

                const scheduleRetry = () => {
                  if (closed || retryTimer !== undefined) return;
                  retryTimer = setTimeout(() => {
                    retryTimer = undefined;
                    if (dirty && !closed) enqueueLatest();
                  }, 50);
                };

                const enqueueLatest = () => {
                  if (closed) return;
                  if ((controller.desiredSize ?? 0) <= 0) {
                    // 慢消费者背压：仅合并标记 dirty 并短延迟复查，绝不无限堆积历史全量快照
                    dirty = true;
                    scheduleRetry();
                    return;
                  }
                  dirty = false;
                  if (retryTimer !== undefined) {
                    clearTimeout(retryTimer);
                    retryTimer = undefined;
                  }
                  try {
                    const data = JSON.stringify(store.getPublicSnapshot());
                    controller.enqueue(encoder.encode(`event: state\ndata: ${data}\n\n`));
                  } catch {
                    closeNow();
                  }
                };

                flushDirty = () => {
                  if (dirty && !closed) enqueueLatest();
                };

                const unsubscribe = store.subscribe(enqueueLatest);
                const keepAlive = setInterval(() => {
                  if (closed || (controller.desiredSize ?? 0) <= 0) return;
                  try {
                    controller.enqueue(encoder.encode(": keep-alive\n\n"));
                  } catch {
                    closeNow();
                  }
                }, 15_000);

                const closeNow = () => {
                  if (closed) return;
                  closed = true;
                  dirty = false;
                  if (retryTimer !== undefined) clearTimeout(retryTimer);
                  clearInterval(keepAlive);
                  unsubscribe();
                  sseClients.delete(closeNow);
                  try {
                    controller.close();
                  } catch {
                    /* 已关闭 */
                  }
                };

                cleanup = closeNow;
                sseClients.add(closeNow);
                req.signal.addEventListener("abort", closeNow, { once: true });
                enqueueLatest();
              },
              pull() {
                flushDirty?.();
              },
              cancel() {
                cleanup?.();
              },
            },
            new CountQueuingStrategy({ highWaterMark: 16 }),
          );

          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }

        // 以下所有接口均强制校验 X-CSRF-Token
        const denied = verifySameOriginBoundary(req, true);
        if (denied) return denied;

        // 3. 更新内存模型配置
        if (pathname === "/api/settings/model" && req.method === "POST") {
          const body = await readJsonBody(req);
          const rawEndpoint = typeof body.endpoint === "string" ? body.endpoint : "";
          const model = typeof body.model === "string" ? body.model.trim() : "";
          const wireApi: ModelWireApi =
            body.wireApi === "responses" ? "responses" : "chat_completions";
          const thinkingMode: ModelThinkingMode =
            body.thinkingMode === "disabled" ? "disabled" : "default";
          const rawEffort = typeof body.reasoningEffort === "string" ? body.reasoningEffort : "";
          const reasoningEffort = VALID_EFFORTS.has(rawEffort as ModelReasoningEffort)
            ? (rawEffort as ModelReasoningEffort)
            : undefined;
          const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;
          const clearApiKey = body.clearApiKey === true;

          if (!model) {
            return jsonResponse({ error: "模型名称不能为空。", code: "invalid_config" }, 400);
          }

          let endpoint: string;
          try {
            endpoint = normalizeModelEndpoint(rawEndpoint);
          } catch (error) {
            const msg = error instanceof ModelClientError ? error.message : "模型端点非法。";
            return jsonResponse({ error: msg, code: "invalid_config" }, 400);
          }

          store.setModelConfig({
            endpoint,
            model,
            wireApi,
            thinkingMode,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(apiKey ? { apiKey } : {}),
            clearApiKey,
          });
          persistCurrentPrefs();
          return jsonResponse({ ok: true, state: store.getPublicSnapshot() });
        }

        // 4. 更新内存 GitHub 认证方式（anonymous / manual / gh-cli）
        if (pathname === "/api/settings/github" && req.method === "POST") {
          const body = await readJsonBody(req);
          const source: GitHubAuthSource =
            body.source === "manual" || body.source === "gh-cli" ? body.source : "none";
          const token = typeof body.token === "string" ? body.token.trim() : undefined;
          store.setGitHubAuth(source, token);
          persistCurrentPrefs();
          return jsonResponse({ ok: true, state: store.getPublicSnapshot() });
        }

        // 5. 发送用户消息（公开 PR 链接直审，普通问题追问）
        if (pathname === "/api/messages" && req.method === "POST") {
          const body = await readJsonBody(req);
          const text = typeof body.text === "string" ? body.text : "";
          const tier: ReviewTier = body.tier === "fast" ? "fast" : "standard";
          const result = await runner.handleUserMessage(text, tier);
          return jsonResponse(
            { ...result, state: store.getPublicSnapshot() },
            result.kind === "review" ? 202 : 200,
          );
        }

        // 6. 停止当前审查/追问（Esc）：等待中止收尾后再返回最终状态，避免前端短暂停留在 running
        if (pathname === "/api/review/stop" && req.method === "POST") {
          const res = runner.stopCurrent();
          if (res.stopped) {
            await store.waitUntilIdle(1500);
          }
          return jsonResponse({ ...res, state: store.getPublicSnapshot() });
        }

        // 7. 从中断处继续（仅补跑未完成主题，0 GitHub 请求，强校验冷却、模型与任务 ID 一致）
        if (pathname === "/api/review/resume" && req.method === "POST") {
          const body = await readJsonBody(req);
          const requestedTier: ReviewTier | undefined =
            body.tier === "standard" || body.tier === "fast" ? body.tier : undefined;
          const runId =
            typeof body.runId === "string" && body.runId.trim() ? body.runId.trim() : undefined;
          const res = runner.resumePrReview({
            ...(requestedTier ? { tier: requestedTier } : {}),
            ...(runId ? { runId } : {}),
          });
          return jsonResponse({ ...res, state: store.getPublicSnapshot() }, 202);
        }

        // 8. 顶栏诊断：三灯一键模型体检（与主审查共享操作互斥，避免并发冲击限流额度）
        if (pathname === "/api/diagnostics/health" && req.method === "POST") {
          if (store.isBusy()) {
            return jsonResponse(
              {
                error: "当前有审查或追问任务正在运行，请等待完成或先停止后再运行模型体检。",
                code: "busy",
              },
              409,
            );
          }
          store.beginOperation();
          let report: Awaited<ReturnType<typeof runModelHealthCheck>>;
          try {
            report = await runModelHealthCheck(store, {
              ...(options.modelFetch ? { fetch: options.modelFetch } : {}),
            });
          } finally {
            store.endOperation();
          }
          return jsonResponse({ report, state: store.getPublicSnapshot() });
        }

        // 9. 顶栏诊断：获取最近 20 条脱敏运行记录
        if (pathname === "/api/runs" && req.method === "GET") {
          return jsonResponse({
            runs: journal.list(),
            journalUnavailable: journal.isUnavailable(),
          });
        }

        return jsonResponse({ error: "未找到对应 API 路由。", code: "not_found" }, 404);
      } catch (error) {
        if (error instanceof RunnerHttpError) {
          return jsonResponse(
            {
              error: error.message,
              code: error.code,
              ...(error.retryAfterSeconds !== undefined
                ? { retryAfterSeconds: error.retryAfterSeconds }
                : {}),
              ...(error.cooldownUntilMs !== undefined
                ? { cooldownUntilMs: error.cooldownUntilMs }
                : {}),
            },
            error.status,
          );
        }
        return jsonResponse({ error: "服务端内部处理失败。", code: "internal_error" }, 500);
      }
    },
  });

  boundPort = server.port ?? options.port ?? 0;

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    csrfToken,
    store,
    journal,
    stop() {
      store.abortCurrentOperation();
      for (const close of [...sseClients]) close();
      server.stop(true);
    },
  };
}
