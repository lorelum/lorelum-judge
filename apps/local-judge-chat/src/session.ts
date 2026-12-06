import { evaluateCode, generateCodeSuggestions, type ReviewMethodInput } from "@lorelum/judge";
import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ModelPort, ModelRequest, RuntimeMessage } from "@lorelum/judge-runtime";
import {
  createOpenAiCompatibleModel,
  describeEndpoint,
  type EndpointDescription,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  PROVIDER_ADAPTER_VERSION,
  PROVIDER_LABEL,
} from "@lorelum/provider-openai-compatible";

const prLink = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?![\w/-])/i;
const fencedCode = /```[^\n]*\n([\s\S]*?)```/;
const labels = { chat: "模型回复", evaluation: "代码评价", suggestions: "修改建议" };
const outcomes = {
  completed: "已完成",
  partial: "部分结果",
  failed: "失败",
  cancelled: "已取消",
};

type Kind = keyof typeof labels;
type Outcome = keyof typeof outcomes;
type Turn = {
  id: string;
  role: "user" | "assistant";
  text: string;
  label?: string;
  report?: string;
};
type Preview = {
  id: string;
  recipient: string;
  config: { model: string };
  messages: readonly RuntimeMessage[];
};
type Pending = { preview: Preview; allow: () => void };
type Job = { id: string; kind: Kind; controller: AbortController; pending: Pending | null };
type ModelConfig = { model: string };
interface Selection {
  provider: ModelPort;
  recipient: string;
  endpoint: string;
  config: ModelConfig;
  method: Extract<ReviewMethodInput, { kind: "llm" }>;
}

export interface ChatSnapshot {
  revision: number;
  model: { endpoint: string; name: string; recipient: string } | null;
  turns: readonly Turn[];
  active: { id: string; kind: Kind; preview: Preview | null; stopping: boolean } | null;
  last: { id: string; status: Outcome } | null;
  canSuggest: boolean;
}

function selectModel(endpoint: EndpointDescription, name: string, apiKey?: string): Selection {
  const provider = createOpenAiCompatibleModel({
    endpoint: endpoint.url,
    ...(apiKey ? { apiKey } : {}),
    fetch: Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        fetch(input, { ...init, redirect: "error" }),
      { preconnect: fetch.preconnect },
    ),
  });
  return {
    provider,
    recipient: `${endpoint.url}/chat/completions`,
    endpoint: endpoint.url,
    config: { model: name },
    method: {
      kind: "llm" as const,
      provider: {
        protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
        adapterVersion: PROVIDER_ADAPTER_VERSION,
      },
      endpointIdentity: endpoint.identity,
      model: { provider: PROVIDER_LABEL, name },
    },
  };
}

function decodedText(value: string) {
  for (;;) {
    const decoded = value
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .replace(/\\\\/g, "\\");
    if (decoded === value) return value;
    value = decoded;
  }
}

function textField(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    throw new Error("请填写有效内容并检查长度。");
  return value.trim();
}

/** Single in-memory UI session. Engine reports and model credentials stay in the host. */
export class ChatSession {
  readonly #listeners = new Set<(revision: number) => void>();
  readonly #turns: Turn[] = [];
  readonly #key?: string;
  readonly #keyEndpoint?: string;
  #revision = 0;
  #selection: Selection | undefined;
  #current: Job | undefined;
  #evaluation: CodeEvaluationReport | undefined;
  #last: { id: string; status: Outcome } | null = null;

  constructor(options: { endpoint?: string; model?: string; apiKey?: string } = {}) {
    if (options.apiKey && !options.endpoint) throw new Error("API key requires a startup endpoint");
    if (options.apiKey && options.endpoint) {
      this.#key = options.apiKey;
      this.#keyEndpoint = describeEndpoint(options.endpoint).url;
    }
    if (options.endpoint !== undefined || options.model !== undefined)
      this.#configure(options.endpoint, options.model);
  }

  #secret(text: string) {
    const key = this.#key;
    return !!key && (text.includes(key) || decodedText(text).includes(key));
  }

  #configure(rawEndpoint: unknown, rawName: unknown) {
    const endpoint = describeEndpoint(textField(rawEndpoint, 2000));
    const name = textField(rawName, 200);
    let address = endpoint.url;
    for (;;) {
      if (this.#secret(address)) throw new Error("接收方地址包含受保护的凭据。");
      const decoded = decodeURIComponent(address);
      if (decoded === address || !/%[0-9a-f]{2}/i.test(decoded)) {
        if (this.#secret(decoded)) throw new Error("接收方地址包含受保护的凭据。");
        break;
      }
      address = decoded;
    }
    if (this.#secret(name)) throw new Error("模型名称包含受保护的凭据。");
    this.#selection = selectModel(
      endpoint,
      name,
      endpoint.url === this.#keyEndpoint ? this.#key : undefined,
    );
  }

  #emit() {
    this.#revision++;
    for (const notify of this.#listeners) notify(this.#revision);
  }

  subscribe(notify: (revision: number) => void) {
    this.#listeners.add(notify);
    return () => {
      this.#listeners.delete(notify);
    };
  }

  snapshot(): ChatSnapshot {
    const selection = this.#selection;
    const active = this.#current;
    return {
      revision: this.#revision,
      model: selection
        ? {
            endpoint: selection.endpoint,
            name: selection.config.model,
            recipient: selection.recipient,
          }
        : null,
      turns: this.#turns.slice(),
      active: active
        ? {
            id: active.id,
            kind: active.kind,
            preview: active.pending?.preview ?? null,
            stopping: active.controller.signal.aborted,
          }
        : null,
      last: this.#last,
      canSuggest: !!this.#evaluation?.result?.problems.length,
    };
  }

  #append(role: Turn["role"], text: string, label?: string, report?: string) {
    this.#turns.push({
      id: crypto.randomUUID(),
      role,
      text: this.#secret(text) ? "[已隐藏凭据]" : text,
      ...(label ? { label } : {}),
      ...(report ? { report: this.#secret(report) ? "报告包含受保护凭据，已隐藏。" : report } : {}),
    });
    if (this.#turns.length > 40) this.#turns.shift();
  }

  #finish(job: Job, status: Outcome, text?: string, report?: string) {
    if (this.#current !== job) return;
    job.controller.abort();
    this.#current = undefined;
    this.#last = { id: job.id, status };
    const label = labels[job.kind];
    this.#append(
      "assistant",
      job.kind === "chat" && text && status === "completed"
        ? text
        : [text, `${label}${outcomes[status]}。`].filter(Boolean).join("\n\n"),
      label,
      report,
    );
    this.#emit();
  }

  #model(job: Job, selection: Selection): ModelPort {
    return {
      generate: async (request: ModelRequest) => {
        const signal = AbortSignal.any([job.controller.signal, request.signal]);
        signal.throwIfAborted();
        if (job.pending) throw new Error("已有模型请求等待审核。");
        if (request.messages.some(({ content }) => this.#secret(content)))
          throw new Error("请求包含受保护的凭据。");
        const preview: Preview = {
          id: crypto.randomUUID(),
          recipient: selection.recipient,
          config: selection.config,
          messages: structuredClone(request.messages),
        };
        const decision = Promise.withResolvers<void>();
        const abort = () => decision.reject(signal.reason);
        job.pending = { preview, allow: decision.resolve };
        signal.addEventListener("abort", abort, { once: true });
        this.#emit();
        try {
          await decision.promise;
          signal.throwIfAborted();
          return await selection.provider.generate({
            ...request,
            signal,
            messages: preview.messages,
            config: preview.config,
          });
        } finally {
          signal.removeEventListener("abort", abort);
          if (job.pending?.preview === preview) {
            job.pending = null;
            if (this.#current === job) this.#emit();
          }
        }
      },
    };
  }

  async #run(job: Job, selection: Selection, text: string, snippet: boolean) {
    const model = this.#model(job, selection);
    const signal = job.controller.signal;
    const ports = { model, method: selection.method, signal, allowModelDisclosure: true };
    try {
      if (job.kind === "chat") {
        const messages = this.#turns
          .slice(-12)
          .map(({ role, text: content }) => ({ role, content }));
        const reply = await model.generate({
          runId: job.id,
          stepIndex: 0,
          signal,
          messages,
          tools: [],
        });
        signal.throwIfAborted();
        if (reply.kind !== "message") throw new Error("模型未返回文本。");
        this.#finish(job, "completed", reply.content);
      } else if (job.kind === "evaluation") {
        const pr = snippet ? null : text.match(prLink)?.[0];
        const fence = snippet ? null : text.match(fencedCode);
        const request = snippet ? "" : text.replace(pr ?? fence?.[0] ?? "", "").trim();
        const target = pr ?? { kind: "snippet" as const, text: fence?.[1] ?? text };
        const result = await evaluateCode({ target, ...(request ? { request } : {}) }, ports);
        if (this.#current !== job) return;
        if (!result.ok)
          return this.#finish(
            job,
            signal.aborted ? "cancelled" : "failed",
            undefined,
            JSON.stringify(result.issues, null, 2),
          );
        const report = result.value;
        if (!signal.aborted && (report.status === "completed" || report.status === "partial"))
          this.#evaluation = report;
        const findings = report.result?.problems ?? [];
        const judgment = report.result?.verdicts.find(
          ({ verdict }) => verdict === "unmet" || verdict === "weak",
        );
        const summary = findings.length
          ? findings
              .slice(0, 5)
              .map(({ title, condition, impact }) =>
                [title, condition, impact].filter(Boolean).join("\n"),
              )
              .join("\n\n")
          : judgment?.rationale;
        const diagnostics = [
          ...report.preparation.flatMap(({ stage, error }) =>
            error ? [`${stage}: ${error}`] : [],
          ),
          ...report.issues.map(({ code, message }) => `${code}: ${message}`),
        ];
        const details = diagnostics.length
          ? `${result.text}\n\n## 诊断\n\n${diagnostics.map((line) => `- ${line}`).join("\n")}`
          : result.text;
        this.#finish(job, signal.aborted ? "cancelled" : report.status, summary, details);
      } else {
        const evaluation = this.#evaluation;
        if (!evaluation) throw new Error("请先完成代码评价。");
        const result = await generateCodeSuggestions({ evaluation }, ports);
        if (!result.ok)
          return this.#finish(
            job,
            signal.aborted ? "cancelled" : "failed",
            undefined,
            JSON.stringify(result.issues, null, 2),
          );
        const suggestions = result.value.result?.suggestions ?? [];
        const summary = suggestions.length
          ? suggestions
              .slice(0, 5)
              .map(({ problem, direction }) => `${problem}\n${direction}`)
              .join("\n\n")
          : result.value.gaps[0]?.message;
        this.#finish(job, signal.aborted ? "cancelled" : result.value.status, summary, result.text);
      }
    } catch {
      if (signal.aborted) this.#finish(job, "cancelled");
      else this.#finish(job, "failed", "请求未完成。请检查模型连接、权限或输入材料。");
    }
  }

  dispatch(action: string, payload: unknown) {
    try {
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new Error("请求格式不正确。");
      const data = payload as Record<string, unknown>;
      const active = this.#current;
      if (action === "stop") {
        if (!active || active.id !== data.id) throw new Error("该任务已结束。");
        active.pending = null;
        active.controller.abort();
        this.#emit();
        return { ok: true as const };
      }
      if (action === "approve") {
        const pending = active?.pending;
        if (!active || !pending || pending.preview.id !== data.id)
          throw new Error("请求已变化，请查看最新预览。");
        active.pending = null;
        pending.allow();
        this.#emit();
        return { ok: true as const };
      }
      if (active) throw new Error("请等待当前任务完成或先取消。");
      if (action === "configure") {
        this.#configure(data.endpoint, data.model);
        this.#emit();
        return { ok: true as const };
      }
      if (action !== "submit" && action !== "suggest") throw new Error("未知操作。");
      const selection = this.#selection;
      if (!selection) throw new Error("请先配置模型。");
      const text =
        action === "suggest" ? "根据当前评价生成修改建议" : textField(data.text, 120_000);
      if (this.#secret(text)) throw new Error("输入包含受保护的凭据。");
      const snippet = action === "submit" && data.snippet === true;
      const pr = !snippet && prLink.test(text);
      const fence = !snippet && fencedCode.test(text);
      if (pr && fence) throw new Error("请在同一次评价中只提供一段代码或一个 PR 链接。");
      const kind: Kind =
        snippet || pr || fence
          ? "evaluation"
          : action === "suggest" ||
              (/(?:当前|刚才|上次|这份).*评价/u.test(text) &&
                /修改建议|修复建议|怎么改/u.test(text))
            ? "suggestions"
            : "chat";
      if (kind === "suggestions" && !this.#evaluation?.result?.problems.length)
        throw new Error("当前评价没有可用于生成建议的具体问题。");
      if (kind === "evaluation") this.#evaluation = undefined;
      const job: Job = {
        id: crypto.randomUUID(),
        kind,
        controller: new AbortController(),
        pending: null,
      };
      this.#current = job;
      this.#append("user", text);
      this.#emit();
      void this.#run(job, selection, text, snippet);
      return { ok: true as const, id: job.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : "操作未完成。";
      return { ok: false as const, error: this.#secret(message) ? "配置未通过检查。" : message };
    }
  }
}
