/**
 * 模块 2 终端模型体检脚本：
 * - 显式读取项目根目录 `.env`（已被 .gitignore 忽略），不读取也不修改系统/终端全局环境变量；
 * - 命令行参数（--endpoint / --model / --thinking）可临时覆盖 `.env` 里的非敏感配置；
 * - 拒绝命令行明文传 `--api-key`（防进入终端历史）；若 `.env` 未填密钥则在交互终端无回显输入。
 *
 * 常见用法：
 *   bun run scripts/demo-model.ts                                        # 直接读项目 .env（缺项交互补齐）
 *   bun run scripts/demo-model.ts --model deepseek-v4.1-flash            # 复用 .env 端点与密钥，仅临时换模型名
 *   bun run scripts/demo-model.ts --no-dotenv --endpoint http://127.0.0.1:8080/v1 --model demo --no-key
 */
import { createInterface } from "node:readline/promises";
import {
  callOpenAiModel,
  ModelClientError,
  type ModelReasoningEffort,
  type ModelThinkingMode,
  type ModelWireApi,
} from "../packages/core/src/index.js";
import { loadLocalDotEnv } from "./load-local-env.js";

interface CliArgs {
  endpoint?: string;
  model?: string;
  wireApi?: ModelWireApi;
  thinkingMode?: ModelThinkingMode;
  reasoningEffort?: ModelReasoningEffort;
  noKey: boolean;
  keyStdin: boolean;
  noDotEnv: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const result: CliArgs = { noKey: false, keyStdin: false, noDotEnv: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--api-key" || arg === "--key" || arg?.startsWith("--api-key=")) {
      console.error(
        "拒绝从命令行参数读取 API Key（命令行参数会被写入终端历史和进程列表）。请写入项目 .env 或在交互提示中无回显输入。",
      );
      process.exit(2);
    }
    if (arg === "--endpoint") {
      const value = argv[++i]?.trim();
      if (value) result.endpoint = value;
    } else if (arg === "--model") {
      const value = argv[++i]?.trim();
      if (value) result.model = value;
    } else if (arg === "--api") {
      const value = argv[++i]?.trim();
      if (value !== "chat_completions" && value !== "responses") {
        console.error("--api 只支持 chat_completions 或 responses。");
        process.exit(2);
      }
      result.wireApi = value;
    } else if (arg === "--effort") {
      const value = argv[++i]?.trim();
      const allowed = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
      if (!value || !allowed.has(value)) {
        console.error("--effort 只支持 none / minimal / low / medium / high / xhigh。");
        process.exit(2);
      }
      result.reasoningEffort = value as ModelReasoningEffort;
    } else if (arg === "--thinking") {
      const value = argv[++i]?.trim();
      if (value !== "default" && value !== "disabled") {
        console.error("--thinking 只支持 default 或 disabled。");
        process.exit(2);
      }
      result.thinkingMode = value;
    } else if (arg === "--no-key") {
      result.noKey = true;
    } else if (arg === "--key-stdin") {
      result.keyStdin = true;
    } else if (arg === "--no-dotenv") {
      result.noDotEnv = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "用法：bun run scripts/demo-model.ts [--endpoint <URL>] [--model <名称>] [--thinking default|disabled] [--no-key | --key-stdin] [--no-dotenv]",
          "说明：默认显式读取项目根目录 .env（不碰全局环境变量）；命令行可临时覆盖模型或端点。",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      console.error(`未知参数：${arg}（可用 --help 查看用法）`);
      process.exit(2);
    }
  }
  return result;
}

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function readSecretHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error(
      "当前终端不支持无回显输入，已拒绝明文读取 API Key（请写入项目 .env，或非交互使用 --key-stdin / --no-key）。",
    );
  }

  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();

  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(false);
      } catch {
        /* 忽略退出时终端状态恢复失败 */
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new Error("已取消输入。"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u0008" || ch === "\u007f") {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= " ") value += ch;
      }
    };

    stdin.on("data", onData);
  });
}

async function readSecretFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
}

const args = parseArgs(process.argv.slice(2));
const localEnv = args.noDotEnv ? {} : loadLocalDotEnv();

let endpoint = args.endpoint ?? localEnv.endpoint;
let model = args.model ?? localEnv.model;
const wireApi: ModelWireApi = args.wireApi ?? localEnv.wireApi ?? "chat_completions";
const thinkingMode: ModelThinkingMode = args.thinkingMode ?? localEnv.thinkingMode ?? "default";
const reasoningEffort = args.reasoningEffort ?? localEnv.reasoningEffort;

if ((!endpoint || !model) && !process.stdin.isTTY) {
  console.error(
    "未在项目 .env 中找到完整模型配置；请在 E:\\lorelum-judge-v2\\.env 填写 LORELUM_MODEL_ENDPOINT / LORELUM_MODEL_NAME，或通过 --endpoint / --model 指定。",
  );
  process.exit(2);
}

if (!endpoint)
  endpoint = await promptLine("模型端点 Base URL（例如 https://api.example.com/v1）：");
if (!model) model = await promptLine("模型名称（例如 deepseek-v4.1-flash）：");

if (!endpoint || !model) {
  console.error("模型端点和模型名称不能为空。");
  process.exit(2);
}

let apiKey: string | undefined;
if (args.noKey) {
  apiKey = undefined;
} else if (args.keyStdin) {
  const key = await readSecretFromStdin();
  apiKey = key || undefined;
} else if (localEnv.apiKey) {
  apiKey = localEnv.apiKey;
} else if (process.stdin.isTTY) {
  try {
    const key = await readSecretHidden(
      "API Key（输入不回显，仅本次进程内存有效；无密钥直接回车）：",
    );
    apiKey = key || undefined;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(130);
  }
}

console.log(
  `模型体检：${model}（协议：${wireApi}，思考模式：${thinkingMode}${reasoningEffort ? `，强度：${reasoningEffort}` : ""}） -> ${endpoint}${
    localEnv.loadedFrom ? " [配置来源：项目 .env]" : ""
  }`,
);
let headersSeen = false;
let thinkingLogged = false;
let firstTextLogged = false;

try {
  const result = await callOpenAiModel({
    endpoint,
    model,
    wireApi,
    ...(apiKey ? { apiKey } : {}),
    thinkingMode,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    idleTimeoutMs: 45_000,
    timeoutMs: 60_000,
    messages: [
      { role: "system", content: '只返回严格 JSON：{"ok":true,"note":"一句简短中文"}' },
      { role: "user", content: "请确认连接与 JSON 输出正常。" },
    ],
    onHeartbeat: (hb) => {
      if (hb.kind === "headers" && !headersSeen) {
        headersSeen = true;
        console.log(`  [1/3 连接与鉴权] 收到 HTTP ${hb.httpStatus}（格式：${hb.format}）`);
      } else if (hb.kind === "sse_event" && hb.publicTextChars === 0 && !thinkingLogged) {
        thinkingLogged = true;
        console.log("  [2/3 流式传输] 已建立流式连接，模型思考中…");
      } else if (hb.kind === "public_text" && !firstTextLogged) {
        firstTextLogged = true;
        console.log("  [2/3 流式传输] 已收到首段公开正文…");
      }
    },
  });

  console.log(
    `  [2/3 流式传输] 通过（${result.format}，总耗时 ${(result.durationMs / 1000).toFixed(2)}s，finish_reason=${result.finishReason ?? "unknown"}）`,
  );
  let jsonOk = false;
  try {
    const cleaned = result.content.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    jsonOk = typeof parsed === "object" && parsed !== null && parsed.ok === true;
  } catch {
    jsonOk = false;
  }
  console.log(`  [3/3 结构化输出] ${jsonOk ? "通过" : "未通过（返回内容非预期 JSON）"}`);
  if (result.requestId) console.log(`  请求 ID：${result.requestId}`);
} catch (error) {
  if (error instanceof ModelClientError) {
    console.error(
      `体检失败 [${error.code} @ ${error.stage}]：${error.message}${
        error.requestId ? `（请求 ID：${error.requestId}）` : ""
      }`,
    );
  } else {
    console.error("体检失败：", error);
  }
  process.exit(1);
}
