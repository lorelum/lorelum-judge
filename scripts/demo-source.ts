/**
 * 模块 1 终端演示脚本：直接拉取任意公开 GitHub PR 并打印零模型画像。
 * 用法：bun run scripts/demo-source.ts https://github.com/owner/repo/pull/123
 * 如遇 GitHub 匿名每小时 60 次配额限制，可在项目根目录 `.env` 填写只读 GITHUB_TOKEN。
 */
import {
  fetchPublicPrSnapshot,
  formatModuleTitle,
  SourceError,
} from "../packages/core/src/index.js";
import { loadLocalDotEnv, resolveLocalGitHubToken } from "./load-local-env.js";

const prUrl = process.argv[2];
if (!prUrl) {
  console.error("用法：bun run scripts/demo-source.ts <公开 GitHub PR 链接>");
  process.exit(1);
}

const { token, source: authSource } = resolveLocalGitHubToken(loadLocalDotEnv());
let requestCount = 0;

console.log(
  `GitHub 访问方式：${
    authSource === "dotenv"
      ? "项目 .env Token"
      : authSource === "gh-cli"
        ? "复用本机 gh 登录态（仅内存，不落盘）"
        : "匿名公开访问（每小时限 60 次）"
  }`,
);

try {
  const startedAt = Date.now();
  const snapshot = await fetchPublicPrSnapshot(prUrl, {
    ...(token ? { token } : {}),
    onOverview: (overview) => {
      const overviewSec = ((Date.now() - startedAt) / 1000).toFixed(2);
      console.log(
        `[画像就绪 ${overviewSec}s] ${overview.title} (${overview.baseSha.slice(0, 7)} → ${overview.headSha.slice(0, 7)}) · 共 ${overview.fileCounts.total} 文件（核心 ${overview.fileCounts.core} / 测试 ${overview.fileCounts.test} / 文档配置 ${overview.fileCounts.docsConfig}）`,
      );
    },
    onRequest: () => {
      requestCount++;
    },
  });
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

  console.log(
    `全部正文采集完成：${elapsedSec} 秒（GitHub API 请求 ${requestCount} 次，6 路并发，零模型调用）`,
  );

  const byModule = new Map<string, number>();
  for (const file of snapshot.files) {
    const label = formatModuleTitle(file.moduleKey, file.category);
    byModule.set(label, (byModule.get(label) ?? 0) + 1);
  }

  console.log("\n按模块归组：");
  for (const [label, count] of byModule) {
    console.log(`  - ${label}：${count} 个文件`);
  }

  if (snapshot.omitted.length > 0) {
    console.log(`\n未读入正文的文件（${snapshot.omitted.length}）：`);
    for (const item of snapshot.omitted) {
      console.log(`  - ${item.path}：${item.reason}`);
    }
  }
} catch (error) {
  if (error instanceof SourceError) {
    console.error(`取材失败 [${error.code}]：${error.message}`);
  } else {
    console.error("取材失败：", error);
  }
  process.exit(1);
}
