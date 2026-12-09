import type { ReviewMethodInput } from "@lorelum/judge";
import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import {
  createOpenAiCompatibleModel,
  describeEndpoint,
  type EndpointDescription,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  PROVIDER_ADAPTER_VERSION,
  PROVIDER_LABEL,
} from "@lorelum/provider-openai-compatible";

import { type ActivitySnapshot, CallActivity } from "./activity.js";
import { ApprovalModel, type Preview } from "./approval.js";
import {
  type Kind,
  labels,
  type Outcome,
  parseSubmission,
  runChat,
  runEvaluation,
  runSuggestions,
  type TaskResult,
  taskResult,
} from "./tasks.js";

type Work =
  | ReturnType<typeof parseSubmission>
  | { kind: "suggestions"; evaluation: CodeEvaluationReport };
type Turn = {
  id: string;
  role: "user" | "assistant";
  text: string;
  label?: string;
  report?: string;
  activity?: ActivitySnapshot;
};
type Job = {
  id: string;
  kind: Kind;
  controller: AbortController;
  model: ApprovalModel;
  activity: CallActivity;
};
interface Selection {
  provider: ModelPort;
  recipient: string;
  endpoint: string;
  config: Preview["config"];
  method: Extract<ReviewMethodInput, { kind: "llm" }>;
}

export interface ChatSnapshot {
  revision: number;
  model: { endpoint: string; name: string; recipient: string } | null;
  turns: readonly Turn[];
  active: {
    id: string;
    kind: Kind;
    preview: Preview | null;
    stopping: boolean;
    activity: ActivitySnapshot;
  } | null;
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

  #secret = (text: string) => !!this.#key && text.includes(this.#key);

  #configure(rawEndpoint: unknown, rawName: unknown) {
    const address = textField(rawEndpoint, 2000);
    const name = textField(rawName, 200);
    if (this.#secret(address)) throw new Error("接收方地址包含受保护的凭据。");
    if (this.#secret(name)) throw new Error("模型名称包含受保护的凭据。");
    const endpoint = describeEndpoint(address);
    if (this.#secret(endpoint.url)) throw new Error("接收方地址包含受保护的凭据。");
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
            preview: active.model.preview,
            stopping: active.controller.signal.aborted,
            activity: active.activity.snapshot(),
          }
        : null,
      last: this.#last,
      canSuggest: !!this.#evaluation?.result?.problems.length,
    };
  }

  #append(
    role: Turn["role"],
    text: string,
    label?: string,
    report?: string,
    id: string = crypto.randomUUID(),
  ) {
    this.#turns.push({
      id,
      role,
      text: this.#secret(text) ? "[已隐藏凭据]" : text,
      ...(label ? { label } : {}),
      ...(report ? { report: this.#secret(report) ? "报告包含受保护凭据，已隐藏。" : report } : {}),
    });
    if (this.#turns.length > 40) this.#turns.shift();
  }

  #finish(job: Job, result: TaskResult) {
    if (this.#current !== job) return;
    if (
      result.evaluation &&
      !job.controller.signal.aborted &&
      (result.status === "completed" || result.status === "partial")
    )
      this.#evaluation = result.evaluation;
    const activity = job.activity.finish(result.status === "cancelled");
    const userTurn = this.#turns.at(-1);
    if (userTurn?.id === job.id) this.#turns[this.#turns.length - 1] = { ...userTurn, activity };
    this.#current = undefined;
    this.#last = { id: job.id, status: result.status };
    this.#append("assistant", result.text, labels[job.kind], result.report);
    this.#emit();
  }

  async #run(job: Job, selection: Selection, work: Work) {
    const {
      model,
      controller: { signal },
    } = job;
    const ports = { model, method: selection.method, signal, allowModelDisclosure: true };
    let result: TaskResult;
    try {
      switch (work.kind) {
        case "chat": {
          const messages = this.#turns
            .slice(-12)
            .map(({ role, text: content }) => ({ role, content }));
          result = await runChat(model, job.id, signal, messages);
          break;
        }
        case "evaluation":
          result = await runEvaluation(work.input, {
            ...ports,
            ...(typeof work.input.target === "object" && work.input.target.kind === "github"
              ? { sources: { github: { fetch: job.activity.github(this.#secret) } } }
              : {}),
          });
          break;
        case "suggestions":
          result = await runSuggestions(work.evaluation, ports);
          break;
      }
      if (signal.aborted && result.status !== "cancelled")
        result = taskResult(job.kind, "cancelled", undefined, result.report);
    } catch {
      result = signal.aborted
        ? taskResult(job.kind, "cancelled")
        : taskResult(job.kind, "failed", "请求未完成。请检查模型连接、权限或输入材料。");
    }
    this.#finish(job, result);
  }

  dispatch(action: string, payload: unknown) {
    try {
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new Error("请求格式不正确。");
      const data = payload as Record<string, unknown>;
      const active = this.#current;
      if (action === "stop") {
        if (!active || active.id !== data.id) throw new Error("该任务已结束。");
        active.controller.abort();
        this.#emit();
        return { ok: true as const };
      }
      if (action === "approve") {
        if (!active?.model.approve(data.id)) throw new Error("请求已变化，请查看最新预览。");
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
      let work: Work;
      if (action === "suggest") {
        const evaluation = this.#evaluation;
        if (!evaluation?.result?.problems.length)
          throw new Error("当前评价没有可用于生成建议的具体问题。");
        work = { kind: "suggestions", evaluation };
      } else {
        work = parseSubmission(text, data.snippet === true);
      }
      if (work.kind === "evaluation") this.#evaluation = undefined;
      const controller = new AbortController();
      const activity = new CallActivity(() => this.#emit());
      const job: Job = {
        id: crypto.randomUUID(),
        kind: work.kind,
        controller,
        activity,
        model: new ApprovalModel(
          activity.model(selection.provider, selection.config.model, work.kind),
          selection.recipient,
          selection.config,
          controller.signal,
          () => this.#emit(),
          this.#secret,
        ),
      };
      this.#current = job;
      this.#append("user", text, undefined, undefined, job.id);
      this.#emit();
      void this.#run(job, selection, work);
      return { ok: true as const, id: job.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : "操作未完成。";
      return { ok: false as const, error: this.#secret(message) ? "配置未通过检查。" : message };
    }
  }
}
