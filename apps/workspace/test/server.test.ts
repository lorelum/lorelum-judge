import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseUserIntent,
  type RunningWorkspaceServer,
  startWorkspaceServer,
} from "../src/index.js";

function gitBlobSha(text: string): string {
  const buf = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
}

function asFetch(
  fn: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return fn(href, init);
    },
    { preconnect: fetch.preconnect },
  );
}

function sseJsonResponse(payload: unknown, requestId = "req-ok"): Response {
  const enc = new TextEncoder();
  const content = JSON.stringify(payload);
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
      c.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        ),
      );
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-request-id": requestId },
  });
}

function makeMockGitHubFetch(
  files: Record<string, { oldText?: string; newText?: string }>,
  counter: { calls: number },
): typeof fetch {
  const baseSha = "1111111111111111111111111111111111111111";
  const headSha = "2222222222222222222222222222222222222222";
  const blobs = new Map<string, string>();
  const oldTree: Array<{ path: string; type: "blob"; sha: string; mode: string; size: number }> =
    [];
  const newTree: Array<{ path: string; type: "blob"; sha: string; mode: string; size: number }> =
    [];

  for (const [path, { oldText, newText }] of Object.entries(files)) {
    if (oldText !== undefined) {
      const sha = gitBlobSha(oldText);
      blobs.set(sha, oldText);
      oldTree.push({
        path,
        type: "blob",
        sha,
        mode: "100644",
        size: Buffer.byteLength(oldText, "utf8"),
      });
    }
    if (newText !== undefined) {
      const sha = gitBlobSha(newText);
      blobs.set(sha, newText);
      newTree.push({
        path,
        type: "blob",
        sha,
        mode: "100644",
        size: Buffer.byteLength(newText, "utf8"),
      });
    }
  }

  return asFetch((url) => {
    counter.calls++;
    if (url.endsWith("/pulls/42")) {
      return Response.json({
        title: "feat(cache): multi-module versioned cache",
        body: "升级缓存键结构",
        base: { sha: baseSha, repo: { full_name: "acme/demo", private: false } },
        head: { sha: headSha, repo: { full_name: "acme/demo", private: false } },
      });
    }
    if (url.includes("/compare/")) {
      return Response.json({ merge_base_commit: { sha: baseSha } });
    }
    if (url.endsWith(`/git/trees/${baseSha}?recursive=1`)) {
      return Response.json({ truncated: false, tree: oldTree });
    }
    if (url.endsWith(`/git/trees/${headSha}?recursive=1`)) {
      return Response.json({ truncated: false, tree: newTree });
    }
    const blobMatch = url.match(/\/git\/blobs\/([0-9a-f]{40})$/);
    if (blobMatch?.[1]) {
      const text = blobs.get(blobMatch[1]);
      if (text !== undefined) {
        return Response.json({
          encoding: "base64",
          content: Buffer.from(text, "utf8").toString("base64"),
        });
      }
    }
    return new Response("Not Found", { status: 404 });
  });
}

async function waitForIdle(server: RunningWorkspaceServer, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!server.store.isBusy()) return;
    await Bun.sleep(15);
  }
  throw new Error("等待后台审查任务完成超时");
}

describe("parseUserIntent", () => {
  test("识别裸链接、带通用动词的链接和带显式 focus 的链接，以及追问和多链接拦截", () => {
    expect(parseUserIntent("https://github.com/acme/demo/pull/42")).toEqual({
      kind: "review",
      pullUrl: "https://github.com/acme/demo/pull/42",
    });
    expect(parseUserIntent("review https://github.com/acme/demo/pull/42/files")).toEqual({
      kind: "review",
      pullUrl: "https://github.com/acme/demo/pull/42",
    });
    expect(parseUserIntent("帮我看下并发安全问题 https://github.com/acme/demo/pull/42")).toEqual({
      kind: "review",
      pullUrl: "https://github.com/acme/demo/pull/42",
      focus: "帮我看下并发安全问题",
    });
    expect(parseUserIntent("第 1 个问题在单线程下还会触发吗？")).toEqual({
      kind: "follow_up",
      question: "第 1 个问题在单线程下还会触发吗？",
    });
    expect(
      parseUserIntent("https://github.com/acme/demo/pull/1 和 https://github.com/acme/demo/pull/2")
        .kind,
    ).toBe("error");
  });
});

describe("本机 loopback 服务安全边界、429 冷却续跑、追问与诊断隔离", () => {
  test("强制拦截跨源/跨站/缺 CSRF 请求，且凭据永不出现在公开状态或运行记录中", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "judge-v2-sec-"));
    const srv = startWorkspaceServer({ journalPath: join(tmpDir, "runs.json") });
    try {
      // 1. 正常引导拿到 csrfToken
      const bootRes = await fetch(`${srv.url}/api/bootstrap`);
      expect(bootRes.status).toBe(200);
      const boot = (await bootRes.json()) as { csrfToken: string; state: unknown };
      expect(boot.csrfToken).toBe(srv.csrfToken);

      // 2. 跨源 Origin 被拒
      const badOrigin = await fetch(`${srv.url}/api/bootstrap`, {
        headers: { origin: "https://evil.example.com" },
      });
      expect(badOrigin.status).toBe(403);

      // 3. Sec-Fetch-Site: cross-site 被拒
      const badSite = await fetch(`${srv.url}/api/bootstrap`, {
        headers: { "sec-fetch-site": "cross-site" },
      });
      expect(badSite.status).toBe(403);

      // 4. POST 缺少 CSRF 被拒
      const noCsrf = await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://llm.example/v1", model: "demo" }),
      });
      expect(noCsrf.status).toBe(403);

      // 5. 配置含密钥的模型与 GitHub Token 后，任何对外接口绝不泄露明文凭据
      const saveModel = await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": srv.csrfToken,
        },
        body: JSON.stringify({
          endpoint: "https://llm.example/v1/",
          model: "demo-flash",
          wireApi: "responses",
          thinkingMode: "disabled",
          reasoningEffort: "medium",
          apiKey: "sk-super-secret-value",
        }),
      });
      expect(saveModel.status).toBe(200);
      const saveText = await saveModel.text();
      expect(saveText).not.toContain("sk-super-secret-value");
      expect(saveText).toContain('"hasApiKey":true');

      const saveGh = await fetch(`${srv.url}/api/settings/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": srv.csrfToken,
        },
        body: JSON.stringify({ source: "manual", token: "ghp_super_secret_token" }),
      });
      expect(saveGh.status).toBe(200);
      expect(await saveGh.text()).not.toContain("ghp_super_secret_token");

      const bootAgain = await (await fetch(`${srv.url}/api/bootstrap`)).text();
      expect(bootAgain).not.toContain("sk-super-secret-value");
      expect(bootAgain).not.toContain("ghp_super_secret_token");
    } finally {
      srv.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("多主题 429 冷却门禁 + 0 GitHub 续跑 + 审后追问 + 切模型失效 + 三灯体检 + 不可写日志隔离", async () => {
    // 构造一个不可写目录路径：把文件路径放在一个普通文件下面，强制触发 mkdirSync 异常
    const tmpDir = mkdtempSync(join(tmpdir(), "judge-v2-run-"));
    const blockingFile = join(tmpDir, "not-a-dir");
    writeFileSync(blockingFile, "readonly-blocker", "utf8");
    const unwritableJournalPath = join(blockingFile, "recent-runs.json");

    let fakeNow = 1_700_000_000_000;
    const ghCounter = { calls: 0 };
    const pad = "// ".concat("p".repeat(900), "\n");
    const githubFetch = makeMockGitHubFetch(
      {
        "packages/a/src/a.ts": {
          oldText: "export const a = 0;\n",
          newText: `${pad}export const a = 1;\n`,
        },
        "packages/b/src/b.ts": {
          oldText: "export const b = 0;\n",
          newText: `${pad}export const b = 2;\n`,
        },
      },
      ghCounter,
    );

    let modelCalls = 0;
    const modelFetch = asFetch((_url, init) => {
      modelCalls++;
      const bodyStr = String(init?.body ?? "");
      // 体检请求
      if (bodyStr.includes("请确认连接、流式传输与 JSON 输出正常")) {
        return sseJsonResponse({ ok: true, note: "正常" }, "req-health");
      }
      // 审后追问请求
      if (bodyStr.includes("第 1 个问题如何复现")) {
        expect(bodyStr).toContain("缓存键缺少版本号");
        return sseJsonResponse("可在升级后用旧查询键直接复现。", "req-followup");
      }
      // 第 1 次主题请求成功
      if (modelCalls === 1) {
        return sseJsonResponse(
          {
            summary: "a 模块有阻塞问题",
            issues: [
              {
                severity: "high",
                title: "缓存键缺少版本号",
                attribution: "introduced",
                locations: [{ path: "packages/a/src/a.ts", side: "new", startLine: 1, endLine: 2 }],
                condition: "升级后命中旧缓存",
                impact: "返回过期排序",
                direction: "把 schema 版本纳入缓存键",
              },
            ],
            authorDecisions: [],
          },
          "req-t1",
        );
      }
      // 第 2 次主题请求遇到 HTTP 429（带 Retry-After: 60）
      if (modelCalls === 2) {
        return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
          status: 429,
          headers: { "retry-after": "60", "x-request-id": "req-t2-429" },
        });
      }
      // 续跑补齐第 2 组成功
      return sseJsonResponse(
        {
          summary: "b 模块未发现问题",
          issues: [],
          authorDecisions: [],
        },
        "req-t2-ok",
      );
    });

    const srv = startWorkspaceServer({
      journalPath: unwritableJournalPath,
      now: () => fakeNow,
      githubFetch,
      modelFetch,
      maxThemeChars: 3_000,
    });

    const headers = {
      "content-type": "application/json",
      "x-csrf-token": srv.csrfToken,
    };

    try {
      // 配置模型
      await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          endpoint: "https://llm.example/v1",
          model: "demo-flash",
          thinkingMode: "default",
          apiKey: "sk-test",
        }),
      });

      // 1. 零拦截直接发送公开 PR 链接
      const sendRes = await fetch(`${srv.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "帮我看缓存问题 https://github.com/acme/demo/pull/42",
          tier: "standard",
        }),
      });
      expect(sendRes.status).toBe(202);
      await waitForIdle(srv);

      const after429 = srv.store.getPublicSnapshot();
      expect(after429.activeRun?.themes).toHaveLength(2);
      expect(after429.activeRun?.status).toBe("partial");
      expect(after429.activeRun?.report?.issues).toHaveLength(1);
      expect(after429.activeRun?.report?.scope.reviewedPaths).toBe(1);
      expect(after429.cooldownRemainingSeconds).toBe(60);
      // 写盘失败已被安静隔离，主审查依然完整输出且内存记录可用
      expect(after429.journalUnavailable).toBe(true);
      const ghCallsAfterFirstRun = ghCounter.calls;
      expect(ghCallsAfterFirstRun).toBeGreaterThan(0);

      // 2. 冷却期内点「从中断处继续」必须被服务端拦截（429），0 新增上游模型请求
      const blockedResume = await fetch(`${srv.url}/api/review/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tier: "standard" }),
      });
      expect(blockedResume.status).toBe(429);
      expect(modelCalls).toBe(2);

      // 3. 推进时钟越过冷却期，再续跑：0 次新增 GitHub 请求，仅补跑第 2 组
      fakeNow += 61_000;
      const resumeRes = await fetch(`${srv.url}/api/review/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tier: "standard" }),
      });
      expect(resumeRes.status).toBe(202);
      await waitForIdle(srv);

      const afterResume = srv.store.getPublicSnapshot();
      expect(afterResume.activeRun?.status).toBe("completed");
      expect(afterResume.activeRun?.report?.badge).toBe("blocking");
      expect(afterResume.activeRun?.report?.scope.reviewedPaths).toBe(2);
      expect(ghCounter.calls).toBe(ghCallsAfterFirstRun); // 严格 0 次重拉 GitHub！
      expect(modelCalls).toBe(3);

      // 4. 审后直接追问（0 GitHub 调用）
      const followRes = await fetch(`${srv.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "第 1 个问题如何复现？" }),
      });
      expect(followRes.status).toBe(200);
      expect(ghCounter.calls).toBe(ghCallsAfterFirstRun);

      // 5. 三灯一键体检（完成后响应中的 state.busy 必须已恢复为 false）
      const healthRes = await fetch(`${srv.url}/api/diagnostics/health`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(healthRes.status).toBe(200);
      const healthData = (await healthRes.json()) as {
        report: {
          ok: boolean;
          lights: {
            auth: { status: string };
            stream: { status: string };
            structured: { status: string };
          };
        };
        state: { busy: boolean };
      };
      expect(healthData.report.ok).toBe(true);
      expect(healthData.state.busy).toBe(false);
      expect(healthData.report.lights.auth.status).toBe("pass");
      expect(healthData.report.lights.stream.status).toBe("pass");
      expect(healthData.report.lights.structured.status).toBe("pass");

      // 6. 最近运行记录列表仍可在内存中读到且已标记 journalUnavailable
      const runsRes = await fetch(`${srv.url}/api/runs`, { headers });
      expect(runsRes.status).toBe(200);
      const runsBody = (await runsRes.json()) as { runs: unknown[]; journalUnavailable: boolean };
      expect(runsBody.runs.length).toBeGreaterThanOrEqual(1);
      expect(runsBody.journalUnavailable).toBe(true);

      // 7. 切换模型后追问上下文立刻失效
      await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          endpoint: "https://llm.example/v1",
          model: "other-model",
          thinkingMode: "default",
        }),
      });
      expect(srv.store.getPublicSnapshot().canFollowUp).toBe(false);
    } finally {
      srv.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("复审回归：切接收方清空旧密钥(F-01)、运行中体检互斥(F-02)、运行中改模型不写回旧检查点(F-03)、旧 runId 拒续跑(F-04)与 SSE 连接推送(F-05)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "judge-v2-reg-"));
    const ghCounter = { calls: 0 };
    const pad = "// ".concat("q".repeat(900), "\n");
    const githubFetch = makeMockGitHubFetch(
      {
        "packages/a/src/a.ts": {
          oldText: "export const a = 0;\n",
          newText: `${pad}export const a = 1;\n`,
        },
        "packages/b/src/b.ts": {
          oldText: "export const b = 0;\n",
          newText: `${pad}export const b = 2;\n`,
        },
      },
      ghCounter,
    );

    const seenAuthByUrl: Array<{ url: string; auth: string | null }> = [];
    let releaseTheme1: (() => void) | undefined;
    let modelReqSeq = 0;

    const modelFetch = asFetch(async (url, init) => {
      seenAuthByUrl.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("请确认连接、流式传输与 JSON 输出正常")) {
        return sseJsonResponse({ ok: true, note: "ok" }, "req-h");
      }
      modelReqSeq++;
      if (modelReqSeq === 1) {
        // 挂起主题 1，让测试在运行中验证互斥体检与切换模型
        await new Promise<void>((resolve) => {
          releaseTheme1 = resolve;
        });
        return new Response("gateway error", { status: 500 });
      }
      return sseJsonResponse({ summary: "ok", issues: [] }, "req-ok");
    });

    const srv = startWorkspaceServer({
      journalPath: join(tmpDir, "runs.json"),
      githubFetch,
      modelFetch,
      maxThemeChars: 3_000,
    });
    const headers = { "content-type": "application/json", "x-csrf-token": srv.csrfToken };

    try {
      // F-01：先配接收方 A + 密钥 A，再切到接收方 B（不填新密钥），体检 B 时绝不能带出密钥 A
      await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          endpoint: "https://provider-a.example/v1",
          model: "model-a",
          apiKey: "sk-only-for-a",
        }),
      });
      await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          endpoint: "https://provider-b.example/v1",
          model: "model-b",
        }),
      });
      expect(srv.store.getPublicSnapshot().model.hasApiKey).toBe(false);
      await fetch(`${srv.url}/api/diagnostics/health`, { method: "POST", headers, body: "{}" });
      expect(seenAuthByUrl.at(-1)?.url).toContain("provider-b.example");
      expect(seenAuthByUrl.at(-1)?.auth).toBeNull();

      // F-05：连接真实 SSE /api/events，确认收到首帧 state 事件并可干净断开
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${srv.url}/api/events`, { signal: sseAbort.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body?.getReader();
      const firstChunk = await reader?.read();
      const text = firstChunk?.value ? new TextDecoder().decode(firstChunk.value) : "";
      expect(text).toContain("event: state");
      expect(text).not.toContain("sk-only-for-a");
      sseAbort.abort();
      await reader?.cancel().catch(() => {});

      // F-02 & F-03：启动审查并在主题 1 挂起期间验证：
      // (a) 并发体检被 409 拦截；(b) 运行中切换模型后，旧任务失败不得发布 canResume=true 或旧检查点
      const startRes = await fetch(`${srv.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "https://github.com/acme/demo/pull/42", tier: "standard" }),
      });
      expect(startRes.status).toBe(202);
      const startedBody = (await startRes.json()) as { runId: string };

      // 等待直到进入主题 1 挂起点
      for (let i = 0; i < 100 && !releaseTheme1; i++) await Bun.sleep(10);
      expect(releaseTheme1).toBeDefined();

      // F-02：运行中并发体检必须返回 409 busy
      const concurrentHealth = await fetch(`${srv.url}/api/diagnostics/health`, {
        method: "POST",
        headers,
        body: "{}",
      });
      expect(concurrentHealth.status).toBe(409);

      // F-03：运行中修改模型为 model-c，再放行旧任务失败
      await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          endpoint: "https://provider-b.example/v1",
          model: "model-c",
        }),
      });
      releaseTheme1?.();
      await waitForIdle(srv);

      const afterMidSwitch = srv.store.getPublicSnapshot();
      expect(afterMidSwitch.activeRun?.failureCard?.canResume).toBe(false);
      expect(srv.store.getResumeBundle()).toBeUndefined();

      // F-04：用错误/过期的 runId 调续跑接口必须返回 409（0 新增模型请求）
      const reqCountBeforeStale = seenAuthByUrl.length;
      // 先造一个可续跑的新中断任务，再用旧 startedBody.runId 去续跑
      modelReqSeq = 0;
      const start2 = await fetch(`${srv.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "https://github.com/acme/demo/pull/42", tier: "standard" }),
      });
      expect(start2.status).toBe(202);
      for (let i = 0; i < 100 && !releaseTheme1; i++) await Bun.sleep(10);
      releaseTheme1?.();
      await waitForIdle(srv);
      expect(srv.store.getResumeBundle()).toBeDefined();

      const staleResume = await fetch(`${srv.url}/api/review/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({ runId: startedBody.runId, tier: "standard" }),
      });
      expect(staleResume.status).toBe(409);
      const staleJson = (await staleResume.json()) as { code: string };
      expect(staleJson.code).toBe("stale_run_id");
      expect(seenAuthByUrl.length).toBe(reqCountBeforeStale + 1); // 只发过第二次任务的第 1 组，stale 续跑发了 0 次
    } finally {
      srv.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("非敏感偏好跨重启自动保留，但 API Key 与手动 GitHub Token 绝不写入偏好文件", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "judge-v2-prefs-"));
    const prefsPath = join(tmpDir, "workspace-prefs.json");
    const journalPath = join(tmpDir, "runs.json");

    const srv1 = startWorkspaceServer({ prefsPath, journalPath });
    try {
      const h1 = { "content-type": "application/json", "x-csrf-token": srv1.csrfToken };
      await fetch(`${srv1.url}/api/settings/model`, {
        method: "POST",
        headers: h1,
        body: JSON.stringify({
          endpoint: "https://llm.example/v1",
          model: "qwen4-max",
          wireApi: "chat_completions",
          thinkingMode: "disabled",
          reasoningEffort: "low",
          apiKey: "sk-must-never-touch-disk",
        }),
      });
      await fetch(`${srv1.url}/api/settings/github`, {
        method: "POST",
        headers: h1,
        body: JSON.stringify({ source: "gh-cli" }),
      });
    } finally {
      srv1.stop();
    }

    // 检查落盘文件内容：记住全部非敏感偏好，绝不含密钥
    const savedRaw = readFileSync(prefsPath, "utf8");
    expect(savedRaw).toContain("qwen4-max");
    expect(savedRaw).toContain("gh-cli");
    expect(savedRaw).not.toContain("sk-must-never-touch-disk");

    // 模拟重启服务：新实例自动恢复非敏感模型与 gh-cli 配置，且不含旧密钥
    const srv2 = startWorkspaceServer({ prefsPath, journalPath });
    try {
      const snap = srv2.store.getPublicSnapshot();
      expect(snap.model.configured).toBe(true);
      expect(snap.model.model).toBe("qwen4-max");
      expect(snap.model.thinkingMode).toBe("disabled");
      expect(snap.model.reasoningEffort).toBe("low");
      expect(snap.model.hasApiKey).toBe(false);
      expect(snap.github.source).toBe("gh-cli");
    } finally {
      srv2.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("POST /api/review/stop 等待取消收尾后直接返回最终非 busy 状态，避免前端停留在运行态", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "judge-v2-stop-"));
    const journalPath = join(tmpDir, "runs.json");
    const ghCounter = { calls: 0 };
    const ghFetch = makeMockGitHubFetch(
      { "packages/auth/src/login.ts": { newText: "export const login = () => true;\n" } },
      ghCounter,
    );
    let streamEntered = false;

    const slowModelFetch = asFetch(async (_url, init) => {
      streamEntered = true;
      const signal = init?.signal;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n',
              ),
            );
            signal?.addEventListener(
              "abort",
              () => {
                try {
                  controller.error(new DOMException("Aborted", "AbortError"));
                } catch {
                  /* 已关闭 */
                }
              },
              { once: true },
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const srv = startWorkspaceServer({
      journalPath,
      githubFetch: ghFetch,
      modelFetch: slowModelFetch,
    });
    try {
      const headers = { "content-type": "application/json", "x-csrf-token": srv.csrfToken };
      await fetch(`${srv.url}/api/settings/model`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          endpoint: "https://llm.example/v1",
          model: "test-model",
          wireApi: "chat_completions",
          thinkingMode: "default",
          apiKey: "sk-stop-test",
        }),
      });

      const startRes = await fetch(`${srv.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "https://github.com/acme/demo/pull/42", tier: "standard" }),
      });
      expect(startRes.status).toBe(202);

      for (let i = 0; i < 100 && !streamEntered; i++) await Bun.sleep(10);
      expect(streamEntered).toBe(true);

      const stopRes = await fetch(`${srv.url}/api/review/stop`, {
        method: "POST",
        headers,
        body: "{}",
      });
      expect(stopRes.status).toBe(200);
      const stopBody = (await stopRes.json()) as {
        stopped: boolean;
        state: { busy: boolean; activeRun?: { status: string; failureCard?: { code: string } } };
      };
      expect(stopBody.stopped).toBe(true);
      expect(stopBody.state.busy).toBe(false);
      expect(stopBody.state.activeRun?.status).toBe("cancelled");
      expect(stopBody.state.activeRun?.failureCard?.code).toBe("cancelled");
    } finally {
      srv.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
