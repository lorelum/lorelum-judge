/**
 * 显式读取项目根目录的本地 `.env` 文件（仅返回局部变量对象）。
 * - 绝不读取系统或终端全局环境变量；
 * - 绝不回写 `process.env`，避免污染后续子进程；
 * - `.env` 已被 `.gitignore` 忽略，仅用于本机便捷调试与显式调用。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ModelReasoningEffort,
  ModelThinkingMode,
  ModelWireApi,
} from "../packages/core/src/index.js";

export interface LocalEnvConfig {
  readonly endpoint?: string;
  readonly model?: string;
  readonly wireApi?: ModelWireApi;
  readonly apiKey?: string;
  readonly thinkingMode?: ModelThinkingMode;
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly githubToken?: string;
  readonly loadedFrom?: string;
}

const DEFAULT_ENV_PATH = resolve(import.meta.dir, "../.env");

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function loadLocalDotEnv(envPath: string = DEFAULT_ENV_PATH): LocalEnvConfig {
  if (!existsSync(envPath)) return {};
  const raw = readFileSync(envPath, "utf8");
  const values = new Map<string, string>();

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = normalized.indexOf("=");
    if (eq <= 0) continue;
    const key = normalized.slice(0, eq).trim();
    const val = unquote(normalized.slice(eq + 1));
    if (key && val) values.set(key, val);
  }

  const endpoint = values.get("LORELUM_MODEL_ENDPOINT");
  const model = values.get("LORELUM_MODEL_NAME");
  const rawWire = values.get("LORELUM_WIRE_API");
  const wireApi: ModelWireApi | undefined =
    rawWire === "responses"
      ? "responses"
      : rawWire === "chat_completions"
        ? "chat_completions"
        : undefined;
  const apiKey = values.get("LORELUM_MODEL_API_KEY");
  const rawThinking = values.get("LORELUM_THINKING_MODE");
  const thinkingMode: ModelThinkingMode | undefined =
    rawThinking === "disabled" ? "disabled" : rawThinking === "default" ? "default" : undefined;
  const rawEffort = values.get("LORELUM_REASONING_EFFORT");
  const validEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
  const reasoningEffort: ModelReasoningEffort | undefined =
    rawEffort && validEfforts.has(rawEffort) ? (rawEffort as ModelReasoningEffort) : undefined;
  const githubToken = values.get("GITHUB_TOKEN");

  if (
    !endpoint &&
    !model &&
    !wireApi &&
    !apiKey &&
    !thinkingMode &&
    !reasoningEffort &&
    !githubToken
  ) {
    return {};
  }

  return {
    ...(endpoint ? { endpoint } : {}),
    ...(model ? { model } : {}),
    ...(wireApi ? { wireApi } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(thinkingMode ? { thinkingMode } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(githubToken ? { githubToken } : {}),
    loadedFrom: envPath,
  };
}

/**
 * 若 `.env` 未单独填写 `GITHUB_TOKEN`，按需向本机已登录的 `gh` CLI（系统钥匙串）读取一次令牌到内存。
 * 令牌绝不写回 `.env`、绝不打印到终端或日志，脚本结束即销毁。
 */
export function resolveLocalGitHubToken(localEnv: LocalEnvConfig): {
  readonly token?: string;
  readonly source: "dotenv" | "gh-cli" | "anonymous";
} {
  if (localEnv.githubToken) {
    return { token: localEnv.githubToken, source: "dotenv" };
  }
  try {
    const proc = Bun.spawnSync(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode === 0) {
      const token = proc.stdout.toString("utf8").trim();
      if (token) return { token, source: "gh-cli" };
    }
  } catch {
    /* 本机未安装 gh CLI 时静默退回匿名公开访问 */
  }
  return { source: "anonymous" };
}
