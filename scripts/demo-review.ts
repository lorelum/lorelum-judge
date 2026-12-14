/**
 * 模块 1 + 2 + 3 端到端终端演示脚本：
 * 拉取公开 PR -> 零模型主题规划 -> 顺序流式审查 + 硬校验 -> 输出四层同源 Markdown 报告。
 * 显式读取项目根目录 `.env` 的模型配置，GitHub 令牌优先复用本机 `gh` 登录态（不落盘）。
 *
 * 用法：
 *   bun run scripts/demo-review.ts <公开 PR 链接> [--fast] [--focus "重点排查方向"] [--model 临时模型名]
 */
import {
  buildReviewPlan,
  executeReviewPlan,
  fetchPublicPrSnapshot,
  formatDeveloperReportMarkdown,
  type ModelReasoningEffort,
  type ModelWireApi,
  type ReviewTier,
  SourceError,
} from "../packages/core/src/index.js";
import { loadLocalDotEnv, resolveLocalGitHubToken } from "./load-local-env.js";

const argv = process.argv.slice(2);
let prUrl: string | undefined;
let tier: ReviewTier = "standard";
let focus: string | undefined;
let modelOverride: string | undefined;
let wireApiOverride: ModelWireApi | undefined;
let thinkingOverride: "default" | "disabled" | undefined;
let effortOverride: ModelReasoningEffort | undefined;
let timeoutSec = 360;
let idleTimeoutSec = 60;

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--fast") tier = "fast";
  else if (arg === "--standard") tier = "standard";
  else if (arg === "--focus") focus = argv[++i]?.trim();
  else if (arg === "--model") modelOverride = argv[++i]?.trim();
  else if (arg === "--api") {
    const val = argv[++i]?.trim();
    if (val === "chat_completions" || val === "responses") wireApiOverride = val;
  } else if (arg === "--effort") {
    const val = argv[++i]?.trim();
    if (val && ["none", "minimal", "low", "medium", "high", "xhigh"].includes(val)) {
      effortOverride = val as ModelReasoningEffort;
    }
  } else if (arg === "--thinking") {
    const val = argv[++i]?.trim();
    if (val === "default" || val === "disabled") thinkingOverride = val;
  } else if (arg === "--timeout") {
    const val = Number(argv[++i]);
    if (Number.isFinite(val) && val > 0) timeoutSec = val;
  } else if (arg === "--idle-timeout") {
    const val = Number(argv[++i]);
    if (Number.isFinite(val) && val > 0) idleTimeoutSec = val;
  } else if (arg && !arg.startsWith("--") && !prUrl) prUrl = arg;
}

if (!prUrl) {
  console.error(
    '用法：bun run scripts/demo-review.ts <公开 PR 链接> [--fast] [--focus "关注点"] [--model <模型名>] [--api chat_completions|responses] [--effort low|medium|high] [--thinking default|disabled] [--timeout <秒>] [--idle-timeout <秒>]',
  );
  process.exit(1);
}

const localEnv = loadLocalDotEnv();
const endpoint = localEnv.endpoint;
const model = modelOverride ?? localEnv.model;
const wireApi: ModelWireApi = wireApiOverride ?? localEnv.wireApi ?? "chat_completions";
const apiKey = localEnv.apiKey;
const thinkingMode = thinkingOverride ?? localEnv.thinkingMode ?? "default";
const reasoningEffort = effortOverride ?? localEnv.reasoningEffort;

if (!endpoint || !model) {
  console.error(
    "请先在 E:\\lorelum-judge-v2\\.env 中填写 LORELUM_MODEL_ENDPOINT 和 LORELUM_MODEL_NAME。",
  );
  process.exit(2);
}

const { token: githubToken } = resolveLocalGitHubToken(localEnv);

try {
  const startedAt = Date.now();
  const snapshot = await fetchPublicPrSnapshot(prUrl, {
    ...(githubToken ? { token: githubToken } : {}),
    onOverview: (ov) => {
      console.log(
        `[画像 ${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${ov.title} (${ov.baseSha.slice(0, 7)} → ${ov.headSha.slice(0, 7)}) · ${ov.fileCounts.total} 文件`,
      );
    },
  });

  const plan = buildReviewPlan(snapshot, tier, { ...(focus ? { focus } : {}) });
  console.log(
    `[规划完成] 档位=${tier}，共 ${plan.themes.length} 组审查主题（预计 ${plan.totalEstimatedChars} 字符），未纳入 ${plan.uncovered.length} 个文件`,
  );
  for (const t of plan.themes) {
    console.log(`  - ${t.id}：${t.title}（${t.paths.length} 文件，约 ${t.estimatedChars} 字符）`);
  }

  let themeStartMs = Date.now();
  let lastHbLogMs = 0;
  let lastBytes = 0;
  let lastEvents = 0;
  let lastChars = 0;

  const result = await executeReviewPlan({
    snapshot,
    plan,
    endpoint,
    model,
    wireApi,
    ...(apiKey ? { apiKey } : {}),
    thinkingMode,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(focus ? { focus } : {}),
    timeoutMs: timeoutSec * 1_000,
    idleTimeoutMs: idleTimeoutSec * 1_000,
    onThemeStart: (theme, idx, total) => {
      themeStartMs = Date.now();
      lastHbLogMs = 0;
      lastBytes = 0;
      lastEvents = 0;
      lastChars = 0;
      console.log(
        `\n▶ 开始主题 ${idx + 1}/${total}：${theme.title}（模型=${model}，协议=${wireApi}${reasoningEffort ? `，强度=${reasoningEffort}` : ""}）`,
      );
    },
    onThemeHeartbeat: (_themeId, hb) => {
      lastBytes = hb.bytesReceived;
      lastEvents = hb.sseEventCount;
      lastChars = hb.publicTextChars;
      const elapsed = ((Date.now() - themeStartMs) / 1000).toFixed(1);
      if (hb.kind === "headers") {
        console.log(`  [心跳 ${elapsed}s] 收到 HTTP ${hb.httpStatus}（格式：${hb.format}）`);
        lastHbLogMs = Date.now();
        return;
      }
      if (Date.now() - lastHbLogMs >= 5_000) {
        lastHbLogMs = Date.now();
        const phase = hb.publicTextChars > 0 ? "生成正文中" : "思考/等待正文中";
        console.log(
          `  [心跳 ${elapsed}s] ${phase} · bytes=${hb.bytesReceived} · sseEvents=${hb.sseEventCount} · publicChars=${hb.publicTextChars}`,
        );
      }
    },
    onThemeComplete: (outcome) => {
      if (outcome.status === "completed") {
        console.log(
          `✓ 完成 ${outcome.themeId}（${((outcome.durationMs ?? 0) / 1000).toFixed(1)}s，确认发现 ${outcome.issues.length} 项）`,
        );
      } else if (outcome.failure) {
        console.error(
          `✗ 主题 ${outcome.themeId} 中断 [${outcome.failure.code} @ ${outcome.failure.stage}]：${outcome.failure.message}（bytes=${lastBytes}, sseEvents=${lastEvents}, publicChars=${lastChars}）`,
        );
        if (outcome.failure.sanitizedReasons?.length) {
          console.error(`  校验详情：${outcome.failure.sanitizedReasons.join("；")}`);
        }
      }
    },
  });

  console.log("\n========================================\n");
  console.log(formatDeveloperReportMarkdown(result.report));
} catch (error) {
  if (error instanceof SourceError) {
    console.error(`取材失败 [${error.code}]：${error.message}`);
  } else {
    console.error("执行失败：", error);
  }
  process.exit(1);
}
