import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type ModelReasoningEffort,
  type ModelThinkingMode,
  type ModelWireApi,
  normalizeModelEndpoint,
} from "@judge/core";
import {
  defaultCsrfTokenPath,
  defaultPrefsPath,
  loadOrCreateLocalCsrfToken,
} from "./server/diagnostics.js";
import { startWorkspaceServer } from "./server/http.js";
import { defaultResolveGhToken } from "./server/runner.js";

function readProjectDotEnv(envPath: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(envPath)) return out;
  try {
    const raw = readFileSync(envPath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eq = normalized.indexOf("=");
      if (eq <= 0) continue;
      const key = normalized.slice(0, eq).trim();
      let val = normalized.slice(eq + 1).trim();
      if (
        val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      ) {
        val = val.slice(1, -1).trim();
      }
      if (key && val) out.set(key, val);
    }
  } catch {
    /* 忽略 .env 读取失败 */
  }
  return out;
}

const argv = process.argv.slice(2);
let port = 4173;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--port") {
    const parsed = Number(argv[++i]);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) port = parsed;
  }
}

const staticDir = resolve(import.meta.dir, "../dist/web");
const server = startWorkspaceServer({
  port,
  staticDir,
  prefsPath: defaultPrefsPath(),
  csrfToken: loadOrCreateLocalCsrfToken(defaultCsrfTokenPath()),
});

// 显式读取项目根目录 .env（绝不读系统全局变量，也绝不把密钥写进 workspace-prefs.json）：
// 1. 首次启动无偏好时直接用 .env 预填模型；
// 2. 重启后若已保存偏好与 .env 同一接收方，自动把 .env 里的 API Key 载入进程内存免重填。
const dotEnv = readProjectDotEnv(resolve(import.meta.dir, "../../../.env"));
const envEndpointRaw = dotEnv.get("LORELUM_MODEL_ENDPOINT");
const envModel = dotEnv.get("LORELUM_MODEL_NAME");
const envApiKey = dotEnv.get("LORELUM_MODEL_API_KEY");
const envWireRaw = dotEnv.get("LORELUM_WIRE_API");
const envWire: ModelWireApi = envWireRaw === "responses" ? "responses" : "chat_completions";
const envThinking: ModelThinkingMode =
  dotEnv.get("LORELUM_THINKING_MODE") === "disabled" ? "disabled" : "default";
const envEffortRaw = dotEnv.get("LORELUM_REASONING_EFFORT");
const validEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const envEffort =
  envEffortRaw && validEfforts.has(envEffortRaw)
    ? (envEffortRaw as ModelReasoningEffort)
    : undefined;

let envNormalizedEndpoint: string | undefined;
if (envEndpointRaw) {
  try {
    envNormalizedEndpoint = normalizeModelEndpoint(envEndpointRaw);
  } catch {
    envNormalizedEndpoint = undefined;
  }
}

const bootSnap = server.store.getPublicSnapshot();
if (!bootSnap.model.configured && envNormalizedEndpoint && envModel) {
  server.store.setModelConfig({
    endpoint: envNormalizedEndpoint,
    model: envModel,
    wireApi: envWire,
    thinkingMode: envThinking,
    ...(envEffort ? { reasoningEffort: envEffort } : {}),
    ...(envApiKey ? { apiKey: envApiKey } : {}),
  });
} else if (
  bootSnap.model.configured &&
  !bootSnap.model.hasApiKey &&
  envApiKey &&
  envNormalizedEndpoint &&
  bootSnap.model.endpoint === envNormalizedEndpoint
) {
  server.store.setModelConfig({
    endpoint: bootSnap.model.endpoint,
    model: bootSnap.model.model,
    wireApi: bootSnap.model.wireApi,
    thinkingMode: bootSnap.model.thinkingMode,
    ...(bootSnap.model.reasoningEffort ? { reasoningEffort: bootSnap.model.reasoningEffort } : {}),
    apiKey: envApiKey,
  });
}

if (!bootSnap.github.configured && defaultResolveGhToken()) {
  server.store.setGitHubAuth("gh-cli");
}

const readySnap = server.store.getPublicSnapshot();
console.log(`Lorelum Judge 本地工作区已启动：${server.url}`);
if (readySnap.model.configured) {
  console.log(
    `已自动就绪模型：${readySnap.model.model}（协议：${readySnap.model.wireApi}，密钥：${
      readySnap.model.hasApiKey ? "已载入内存" : "未设置"
    }，GitHub：${readySnap.github.source}）`,
  );
}
console.log("仅监听本机 127.0.0.1；非敏感偏好自动记住，API Key 仅驻留进程内存。按 Ctrl+C 停止。");

process.on("SIGINT", () => {
  server.stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  server.stop();
  process.exit(0);
});
