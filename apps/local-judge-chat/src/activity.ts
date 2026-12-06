import { isModelPortError, type ModelPort } from "@lorelum/judge-runtime";
import type { Kind } from "./tasks.js";

const maxCalls = 100;
type CallKind = "github" | "model";
type CallStatus = "running" | "completed" | "failed" | "cancelled";
type Call = {
  id: number;
  kind: CallKind;
  label: string;
  startedAt: number;
  status: CallStatus;
  durationMs?: number;
  httpStatus?: number;
};

export type ActivitySnapshot = {
  startedAt: number;
  endedAt?: number;
  counts: Readonly<Record<CallKind, number>>;
  calls: readonly Call[];
};

export class CallActivity {
  readonly #startedAt = Date.now();
  readonly #counts = { github: 0, model: 0 };
  readonly #calls: Call[] = [];
  #endedAt: number | undefined;

  constructor(private readonly onChange: () => void) {}

  snapshot(): ActivitySnapshot {
    return {
      startedAt: this.#startedAt,
      ...(this.#endedAt === undefined ? {} : { endedAt: this.#endedAt }),
      counts: { ...this.#counts },
      calls: this.#calls.slice(),
    };
  }

  finish(cancelled: boolean): ActivitySnapshot {
    const endedAt = Date.now();
    this.#endedAt = endedAt;
    for (const [index, call] of this.#calls.entries()) {
      if (call.status === "running")
        this.#calls[index] = {
          ...call,
          status: cancelled ? "cancelled" : "failed",
          durationMs: Math.max(0, endedAt - call.startedAt),
        };
    }
    return this.snapshot();
  }

  #begin(kind: CallKind, label: string) {
    this.#counts[kind]++;
    const call: Call = {
      id: this.#counts.github + this.#counts.model,
      kind,
      label,
      startedAt: Date.now(),
      status: "running",
    };
    const before = performance.now();
    if (this.#calls.length === maxCalls) this.#calls.shift();
    this.#calls.push(call);
    this.onChange();
    return (status: Exclude<CallStatus, "running">, httpStatus?: number) => {
      const index = this.#calls.indexOf(call);
      if (index === -1 || this.#endedAt !== undefined) return;
      this.#calls[index] = {
        ...call,
        status,
        durationMs: performance.now() - before,
        ...(httpStatus === undefined ? {} : { httpStatus }),
      };
      this.onChange();
    };
  }

  model(provider: ModelPort, name: string, kind: Kind): ModelPort {
    return {
      generate: async (request) => {
        const stage =
          kind === "chat"
            ? "普通对话"
            : kind === "suggestions"
              ? "生成修改建议"
              : request.runId.startsWith("code-preparation-")
                ? `准备证据（第 ${request.stepIndex + 1} 轮）`
                : "正式评价";
        const settled = this.#begin("model", `model.generate(${name}) · ${stage}`);
        try {
          const reply = await provider.generate(request);
          settled(request.signal.aborted ? "cancelled" : "completed");
          return reply;
        } catch (error) {
          settled(
            request.signal.aborted ? "cancelled" : "failed",
            isModelPortError(error) ? error.httpStatus : undefined,
          );
          throw error;
        }
      },
    };
  }

  github(containsKey: (text: string) => boolean): typeof fetch {
    return Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request?.url ?? String(input));
        const method = init?.method ?? request?.method ?? "GET";
        const query = new URLSearchParams();
        for (const name of ["page", "per_page", "recursive"]) {
          const value = url.searchParams.get(name);
          if (value && /^\d+$/.test(value)) query.set(name, value);
        }
        const label = `${method} ${url.pathname}${query.size ? `?${query}` : ""}`;
        const signal = init?.signal ?? request?.signal;
        const settled = this.#begin("github", containsKey(label) ? "[已隐藏路径]" : label);
        try {
          const response = await fetch(input, init);
          settled(
            signal?.aborted ? "cancelled" : response.ok ? "completed" : "failed",
            response.status,
          );
          return response;
        } catch (error) {
          settled(signal?.aborted ? "cancelled" : "failed");
          throw error;
        }
      },
      { preconnect: fetch.preconnect },
    );
  }
}
