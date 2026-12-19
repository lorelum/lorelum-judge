import { describe, expect, test } from "bun:test";
import {
  buildDeveloperReport,
  buildFollowUpMessages,
  buildReviewPlan,
  buildThemeReviewMessages,
  estimateThemePromptOverheadChars,
  executeReviewPlan,
  formatDeveloperReportMarkdown,
  type PrChangedFile,
  type PrSnapshot,
  projectChangedFile,
  verifyThemeOutput,
} from "../src/index.js";

function makeFile(
  path: string,
  options: {
    status?: PrChangedFile["status"];
    category?: PrChangedFile["category"];
    moduleKey?: string;
    oldText?: string;
    newText?: string;
    relativeImports?: readonly string[];
  } = {},
): PrChangedFile {
  const status = options.status ?? "modified";
  const newText = options.newText ?? `export function fn() {\n  return 1;\n}\n`;
  const oldText = options.oldText ?? `export function fn() {\n  return 0;\n}\n`;
  const lineCount = (t: string) =>
    t.length === 0
      ? 0
      : t.endsWith("\n")
        ? t.slice(0, -1).split("\n").length
        : t.split("\n").length;

  return {
    path,
    status,
    category: options.category ?? "core",
    moduleKey: options.moduleKey ?? "src/core",
    ...(status !== "added"
      ? {
          oldFile: {
            side: "old",
            sha: "a".repeat(40),
            text: oldText,
            lineCount: lineCount(oldText),
          },
        }
      : {}),
    ...(status !== "deleted"
      ? {
          newFile: {
            side: "new",
            sha: "b".repeat(40),
            text: newText,
            lineCount: lineCount(newText),
          },
        }
      : {}),
    relativeImports: options.relativeImports ?? [],
  };
}

function makeSnapshot(
  files: readonly PrChangedFile[],
  omitted: PrSnapshot["omitted"] = [],
  headSha = "2222222222222222222222222222222222222222",
): PrSnapshot {
  const core =
    files.filter((f) => f.category === "core").length +
    omitted.filter((o) => o.category === "core").length;
  const testCount =
    files.filter((f) => f.category === "test").length +
    omitted.filter((o) => o.category === "test").length;
  const docsConfig =
    files.filter((f) => f.category === "docs_config").length +
    omitted.filter((o) => o.category === "docs_config").length;

  return {
    pullUrl: "https://github.com/acme/demo/pull/42",
    owner: "acme",
    repo: "demo",
    number: 42,
    title: "feat(cache): include schema version in semantic key",
    body: "将多视图 schema 版本纳入缓存键。",
    baseSha: "1111111111111111111111111111111111111111",
    headSha,
    mergeBaseSha: "1111111111111111111111111111111111111111",
    files,
    omitted,
    fileCounts: { total: files.length + omitted.length, core, test: testCount, docsConfig },
    fetchedAt: 1_700_000_000_000,
  };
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

function sseJsonResponse(payload: unknown, requestId = "req-1"): Response {
  const enc = new TextEncoder();
  const content = JSON.stringify(payload);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`),
      );
      controller.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        ),
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-request-id": requestId },
  });
}

describe("projectChangedFile 与 buildReviewPlan", () => {
  test("小型 PR 保持 1 组主题，标准档自动诚实跳过纯文档与机器快照，快速速览跳过测试", () => {
    const snap = makeSnapshot([
      makeFile("packages/engine/src/cache.ts", { moduleKey: "packages/engine/src" }),
      makeFile("packages/engine/test/cache.test.ts", {
        category: "test",
        moduleKey: "packages/engine/test",
      }),
      makeFile("packages/engine/src/persistence/migrations/meta/0001_snapshot.json", {
        category: "docs_config",
        moduleKey: "packages/engine/persistence",
      }),
      makeFile("README.md", { category: "docs_config", moduleKey: "root" }),
    ]);

    const std = buildReviewPlan(snap, "standard");
    expect(std.themes).toHaveLength(1);
    expect(std.themes[0]?.paths).toEqual([
      "packages/engine/src/cache.ts",
      "packages/engine/test/cache.test.ts",
    ]);
    expect(std.uncovered.map((u) => u.path)).toEqual([
      "README.md",
      "packages/engine/src/persistence/migrations/meta/0001_snapshot.json",
    ]);

    const fast = buildReviewPlan(snap, "fast");
    expect(fast.themes).toHaveLength(1);
    expect(fast.themes[0]?.paths).toEqual(["packages/engine/src/cache.ts"]);
    expect(fast.uncovered.map((u) => u.path)).toEqual([
      "README.md",
      "packages/engine/src/persistence/migrations/meta/0001_snapshot.json",
      "packages/engine/test/cache.test.ts",
    ]);
  });

  test("多模块 PR 按静态相对导入聚类、按真实编译预算拆分、超限单文件归入 uncovered，且拆组保依赖局部性", () => {
    const pad = "// ".concat("x".repeat(450), "\n");
    const snap = makeSnapshot([
      makeFile("packages/alpha/src/a.ts", {
        moduleKey: "packages/alpha",
        newText: pad,
        relativeImports: ["packages/beta/src/b"],
      }),
      makeFile("packages/beta/src/b.ts", {
        moduleKey: "packages/beta",
        newText: pad,
      }),
      makeFile("packages/gamma/src/g.ts", {
        moduleKey: "packages/gamma",
        newText: pad,
      }),
      makeFile("packages/gamma/src/huge.ts", {
        moduleKey: "packages/gamma",
        status: "added",
        newText: "a".repeat(2_000),
      }),
    ]);

    // 预算包含系统提示词固定开销 + 约 1,500 字符代码预算（能装下 a+b，装不下再加 g）
    const overhead = estimateThemePromptOverheadChars(snap);
    const plan = buildReviewPlan(snap, "standard", {
      maxThemeChars: overhead + 1_500,
      maxSingleFileChars: 1_200,
    });

    expect(plan.themes).toHaveLength(2);
    expect(plan.themes[0]?.paths).toEqual(["packages/alpha/src/a.ts", "packages/beta/src/b.ts"]);
    expect(plan.themes[1]?.paths).toEqual(["packages/gamma/src/g.ts"]);
    expect(plan.uncovered).toHaveLength(1);
    expect(plan.uncovered[0]?.path).toBe("packages/gamma/src/huge.ts");
    // 核对真实编译出的消息总字符严格不超过 maxThemeChars
    for (const t of plan.themes) {
      const compiledLen = buildThemeReviewMessages(snap, t).reduce(
        (sum, m) => sum + m.content.length,
        0,
      );
      expect(compiledLen).toBeLessThanOrEqual(overhead + 1_500);
    }

    // 拆超限连通组时，a 导入 z 应优先与 z 同组，而非纯字母序把 a 和 b 凑一起
    const depSnap = makeSnapshot([
      makeFile("src/mod/a.ts", { moduleKey: "src/mod", relativeImports: ["src/mod/z"] }),
      makeFile("src/mod/b.ts", { moduleKey: "src/mod" }),
      makeFile("src/mod/z.ts", { moduleKey: "src/mod" }),
    ]);
    const depPlan = buildReviewPlan(depSnap, "standard", { maxFilesPerTheme: 2 });
    expect(depPlan.themes).toHaveLength(2);
    expect(depPlan.themes[0]?.paths).toEqual(["src/mod/a.ts", "src/mod/z.ts"]);
    expect(depPlan.themes[1]?.paths).toEqual(["src/mod/b.ts"]);
  });

  test("大修改文件投影变更 hunk，LCS 超上限保留双侧全文，仅改 EOF 换行定位到末尾", () => {
    // 1. 普通修改文件：统一采用紧凑 Diff Hunk（±5 行），绝不为了改 1 行喂整文件
    const oldLines = Array.from({ length: 300 }, (_, i) => `const line${i + 1} = ${i + 1};`);
    const newLines = [...oldLines];
    newLines[199] = "const line200 = 999;";
    const slice = projectChangedFile(
      makeFile("packages/engine/src/big.ts", {
        oldText: `${oldLines.join("\n")}\n`,
        newText: `${newLines.join("\n")}\n`,
      }),
    );
    expect(slice.renderedText).toContain("N200: const line200 = 999;");
    expect(slice.renderedText).toContain("O200: const line200 = 200;");
    expect(slice.renderedText).not.toContain("N1: const line1 = 1;");
    expect(slice.visibleRanges.new).toEqual([{ start: 195, end: 205 }]);

    // 1b. 中小修改文件（50 行只改第 25 行）同样按 Diff Hunk（20..30）投影，不发整文件
    const medOld = Array.from({ length: 50 }, (_, i) => `const m${i + 1} = ${i + 1};`);
    const medNew = [...medOld];
    medNew[24] = "const m25 = 999;";
    const medSlice = projectChangedFile(
      makeFile("packages/engine/src/med.ts", {
        oldText: `${medOld.join("\n")}\n`,
        newText: `${medNew.join("\n")}\n`,
      }),
    );
    expect(medSlice.visibleRanges.new).toEqual([{ start: 20, end: 30 }]);

    // 2. 700 行首尾各改一行（700*700 > 400_000）：必须同时保留 old 侧，不静默丢弃
    const farOld = Array.from({ length: 700 }, (_, i) => `x${i + 1}`);
    const farNew = [...farOld];
    farNew[0] = "x1_changed";
    farNew[699] = "x700_changed";
    const farSlice = projectChangedFile(
      makeFile("src/far.ts", {
        oldText: `${farOld.join("\n")}\n`,
        newText: `${farNew.join("\n")}\n`,
      }),
    );
    expect(farSlice.visibleRanges.new).toEqual([{ start: 1, end: 700 }]);
    expect(farSlice.visibleRanges.old).toEqual([{ start: 1, end: 700 }]);

    // 3. 300 行文件仅删除末尾 EOF 换行：应展示末尾行并标明换行变化
    const eofText = oldLines.join("\n");
    const eofSlice = projectChangedFile(
      makeFile("src/eof.ts", { oldText: `${eofText}\n`, newText: eofText }),
    );
    expect(eofSlice.renderedText).toContain("仅文件末尾换行符变化");
    expect(eofSlice.visibleRanges.new).toEqual([{ start: 291, end: 300 }]);
  });
});

describe("verifyThemeOutput 确定性硬校验", () => {
  test("拒绝未送入路径、越界行号、尾空格折叠路径、非法 JSON 与截断输出", () => {
    const oldLines = Array.from({ length: 300 }, (_, i) => `const v${i + 1} = ${i + 1};`);
    const newLines = [...oldLines];
    newLines[199] = "const v200 = broken();";
    const snap = makeSnapshot([
      makeFile("src/big.ts", {
        oldText: `${oldLines.join("\n")}\n`,
        newText: `${newLines.join("\n")}\n`,
      }),
    ]);
    const theme = buildReviewPlan(snap, "standard").themes[0];
    expect(theme).toBeDefined();
    if (!theme) return;

    expect(verifyThemeOutput('{"summary":"ok","issues":[]}', "length", theme, snap)).toMatchObject({
      ok: false,
      code: "truncated_output",
    });

    expect(verifyThemeOutput("这里不是 JSON", "stop", theme, snap)).toMatchObject({
      ok: false,
      code: "invalid_json",
    });

    // 路径带尾空格不得被 trim 折叠匹配到 src/big.ts
    expect(
      verifyThemeOutput(
        JSON.stringify({
          summary: "有风险",
          issues: [
            {
              severity: "high",
              title: "路径不精确",
              attribution: "introduced",
              locations: [{ path: "src/big.ts ", side: "new", startLine: 199, endLine: 200 }],
              condition: "c",
              impact: "i",
              direction: "d",
            },
          ],
        }),
        "stop",
        theme,
        snap,
      ),
    ).toMatchObject({ ok: false, code: "invalid_evidence" });

    // 引用大文件未展示的第 10 行（可见区间 175-225）拒收
    expect(
      verifyThemeOutput(
        JSON.stringify({
          summary: "有风险",
          issues: [
            {
              severity: "medium",
              title: "幻觉行号",
              attribution: "introduced",
              locations: [{ path: "src/big.ts", side: "new", startLine: 10, endLine: 12 }],
              condition: "c",
              impact: "i",
              direction: "d",
            },
          ],
        }),
        "stop",
        theme,
        snap,
      ),
    ).toMatchObject({ ok: false, code: "invalid_evidence" });

    // 合法行号通过，并自动附带固定快照原文 quote
    const validRes = verifyThemeOutput(
      JSON.stringify({
        summary: "发现 1 处问题",
        issues: [
          {
            severity: "high",
            title: "第 200 行调用损坏函数",
            attribution: "introduced",
            locations: [{ path: "src/big.ts", side: "new", startLine: 199, endLine: 201 }],
            condition: "执行到 200 行",
            impact: "运行崩溃",
            direction: "修复调用",
          },
        ],
      }),
      "stop",
      theme,
      snap,
    );
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      expect(validRes.issues[0]?.quote).toContain("N200: const v200 = broken();");
    }
  });
});

describe("executeReviewPlan、检查点身份绑定、去重边界与取消竞态", () => {
  test("429 保留第 1 组，续跑保持原 focus 且仅补跑第 2 组，跨版本误用检查点必须拒收", async () => {
    const pad = "// ".concat("z".repeat(450), "\n");
    const snap = makeSnapshot([
      makeFile("packages/a/src/a.ts", {
        moduleKey: "packages/a",
        newText: `${pad}export const a = 1;\n`,
      }),
      makeFile("packages/b/src/b.ts", {
        moduleKey: "packages/b",
        newText: `${pad}export const b = 2;\n`,
      }),
    ]);
    const focus = "重点排查缓存失效问题";
    const overhead = estimateThemePromptOverheadChars(snap, focus);
    const plan = buildReviewPlan(snap, "standard", { maxThemeChars: overhead + 900, focus });
    expect(plan.themes).toHaveLength(2);

    const incrementalCounts: number[] = [];
    let callCount = 0;

    // 第一轮：第 1 组同位置报两个独立缺陷（不得被误合并），第 2 组遇到 429
    const firstRun = await executeReviewPlan({
      snapshot: snap,
      plan,
      endpoint: "https://llm.example.test/v1",
      model: "demo-flash",
      focus,
      onThemeComplete: (_outcome, incReport) => {
        incrementalCounts.push(incReport.issues.length);
      },
      fetch: asFetch((_url, init) => {
        callCount++;
        expect(String(init?.body ?? "")).toContain(focus);
        if (callCount === 1) {
          return sseJsonResponse(
            {
              summary: "模块 a 有 2 个独立问题",
              issues: [
                {
                  severity: "high",
                  title: "缓存键未带版本号",
                  attribution: "introduced",
                  locations: [
                    { path: "packages/a/src/a.ts", side: "new", startLine: 1, endLine: 2 },
                  ],
                  condition: "升级后复用旧缓存",
                  impact: "返回脏数据",
                  direction: "将版本号纳入缓存键",
                },
                {
                  severity: "medium",
                  title: "未处理写入失败返回值",
                  attribution: "introduced",
                  locations: [
                    { path: "packages/a/src/a.ts", side: "new", startLine: 1, endLine: 2 },
                  ],
                  condition: "磁盘满时",
                  impact: "静默丢失状态",
                  direction: "检查返回值并上报错误",
                },
              ],
              authorDecisions: [
                { question: "是否允许空输入？", reason: "模块 a 缓存键计算未判空" },
              ],
            },
            "req-theme-1",
          );
        }
        return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
          status: 429,
          headers: { "retry-after": "120", "x-request-id": "req-theme-2-429" },
        });
      }),
    });

    expect(callCount).toBe(2);
    expect(firstRun.stoppedReason).toBe("rate_limited");
    expect(firstRun.lastFailure?.failure.retryAfterSeconds).toBe(120);
    expect(firstRun.report.badge).toBe("partial");
    // 同一位置两个不同标题的独立问题均应保留
    expect(firstRun.report.issues).toHaveLength(2);
    expect(firstRun.report.scope.reviewedPaths).toBe(1);
    expect(incrementalCounts).toEqual([2, 2]);

    // 跨版本（headSha 变了）复用旧检查点必须直接拒收
    const newerSnap = makeSnapshot(snap.files, [], "3333333333333333333333333333333333333333");
    const newerPlan = buildReviewPlan(newerSnap, "standard", {
      maxThemeChars: overhead + 900,
      focus,
    });
    await expect(
      executeReviewPlan({
        snapshot: newerSnap,
        plan: newerPlan,
        endpoint: "https://llm.example.test/v1",
        model: "demo-flash",
        resumeFrom: firstRun.checkpoint,
        fetch: asFetch(() => sseJsonResponse({ summary: "x", issues: [] })),
      }),
    ).rejects.toThrow("不匹配");

    // 合法续跑：自动沿用原 focus，仅补跑第 2 组，并保留两个模块理由不同的同类待确认项
    let resumeCalls = 0;
    const resumed = await executeReviewPlan({
      snapshot: snap,
      plan,
      endpoint: "https://llm.example.test/v1",
      model: "demo-flash",
      resumeFrom: firstRun.checkpoint,
      fetch: asFetch((_url, init) => {
        resumeCalls++;
        expect(String(init?.body ?? "")).toContain(focus);
        return sseJsonResponse(
          {
            summary: "模块 b 有 1 处低优提示",
            issues: [
              {
                severity: "low",
                title: "缺少错误日志上下文",
                attribution: "introduced",
                locations: [{ path: "packages/b/src/b.ts", side: "new", startLine: 1, endLine: 2 }],
                condition: "下游异常时",
                impact: "排障耗时增加",
                direction: "补充结构化字段",
              },
            ],
            authorDecisions: [
              { question: "是否允许空输入？", reason: "模块 b 解析入口未限制空串" },
            ],
          },
          "req-theme-2-ok",
        );
      }),
    });

    expect(resumeCalls).toBe(1);
    expect(resumed.stoppedReason).toBe("completed");
    expect(resumed.report.badge).toBe("blocking");
    expect(resumed.report.scope.reviewedPaths).toBe(2);
    expect(resumed.report.issues.map((i) => i.severity)).toEqual(["high", "medium", "low"]);
    expect(resumed.report.pending.authorDecisions).toHaveLength(2);

    const md = formatDeveloperReportMarkdown(resumed.report);
    expect(md).toContain("[存在阻塞]");
    expect(md).toContain("缓存键未带版本号");
    expect(md).toContain("经校验已审 2/2 个变更文件");

    const followUp = buildFollowUpMessages(resumed.report, "第 1 个问题如何验证？");
    expect(followUp[0]?.content).toContain("缓存键未带版本号");
    expect(followUp[0]?.content).toContain("1111111 → 2222222");
    expect(followUp[1]?.content).toBe("第 1 个问题如何验证？");
  });

  test("收尾心跳期间触发取消不得提交已完成，无缺陷返回 no_blocking，校验失败 0 覆盖", async () => {
    const snap = makeSnapshot([makeFile("src/clean.ts")]);
    const plan = buildReviewPlan(snap, "standard");

    // 1. 末次 public_text 心跳中触发取消（非流式 JSON 响应），必须判 cancelled 且 0 覆盖
    const ac = new AbortController();
    const cancelledRun = await executeReviewPlan({
      snapshot: snap,
      plan,
      endpoint: "https://llm.example.test/v1",
      model: "demo-flash",
      signal: ac.signal,
      onThemeHeartbeat: (_id, hb) => {
        if (hb.kind === "public_text") ac.abort();
      },
      fetch: asFetch(
        () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: { content: JSON.stringify({ summary: "ok", issues: [] }) },
                  finish_reason: "stop",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    });
    expect(cancelledRun.stoppedReason).toBe("cancelled");
    expect(cancelledRun.report.badge).toBe("cancelled");
    expect(cancelledRun.report.scope.reviewedPaths).toBe(0);

    // 2. 校验失败时 0 覆盖
    const badRun = await executeReviewPlan({
      snapshot: snap,
      plan,
      endpoint: "https://llm.example.test/v1",
      model: "demo-flash",
      fetch: asFetch(() =>
        sseJsonResponse({
          summary: "有幻觉",
          issues: [
            {
              severity: "high",
              title: "越界行",
              attribution: "introduced",
              locations: [{ path: "src/clean.ts", side: "new", startLine: 99, endLine: 100 }],
              condition: "c",
              impact: "i",
              direction: "d",
            },
          ],
        }),
      ),
    });
    expect(badRun.report.badge).toBe("failed");
    expect(badRun.report.scope.reviewedPaths).toBe(0);

    // 3. 正常无缺陷
    const cleanRun = await executeReviewPlan({
      snapshot: snap,
      plan,
      endpoint: "https://llm.example.test/v1",
      model: "demo-flash",
      fetch: asFetch(() =>
        sseJsonResponse({ summary: "改动清晰，未发现缺陷。", issues: [], authorDecisions: [] }),
      ),
    });
    expect(cleanRun.report.badge).toBe("no_blocking");
    expect(cleanRun.report.scope.reviewedPaths).toBe(1);
    const firstTheme = plan.themes[0];
    expect(firstTheme).toBeDefined();
    if (firstTheme) expect(buildThemeReviewMessages(snap, firstTheme).length).toBe(2);
    expect(buildDeveloperReport(snap, plan, cleanRun.outcomes).badge).toBe("no_blocking");
  });
});
