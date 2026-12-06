import type { ModelPort, ModelRequest, RuntimeMessage } from "@lorelum/judge-runtime";

export type Preview = {
  readonly id: string;
  readonly recipient: string;
  readonly config: { readonly model: string };
  readonly messages: readonly RuntimeMessage[];
};

type Decision = { preview: Preview; signal: AbortSignal; allow: () => void };

export class ApprovalModel implements ModelPort {
  #pending: Decision | undefined;

  constructor(
    private readonly provider: ModelPort,
    private readonly recipient: string,
    private readonly config: Preview["config"],
    private readonly taskSignal: AbortSignal,
    private readonly onChange: () => void,
    private readonly containsKey: (text: string) => boolean,
  ) {}

  get preview(): Preview | null {
    const pending = this.#pending;
    return pending && !pending.signal.aborted ? pending.preview : null;
  }

  approve(id: unknown): boolean {
    const pending = this.#pending;
    if (!pending || pending.signal.aborted || pending.preview.id !== id) return false;
    this.#pending = undefined;
    pending.allow();
    this.onChange();
    return true;
  }

  async generate(request: ModelRequest) {
    const signal = AbortSignal.any([this.taskSignal, request.signal]);
    signal.throwIfAborted();
    if (this.#pending) throw new Error("已有模型请求等待审核。");
    if (request.messages.some(({ content }) => this.containsKey(content)))
      throw new Error("请求包含受保护的凭据。");

    const preview: Preview = {
      id: crypto.randomUUID(),
      recipient: this.recipient,
      config: this.config,
      messages: structuredClone(request.messages),
    };
    const decision = Promise.withResolvers<void>();
    const abort = () => decision.reject(signal.reason);
    const pending = { preview, signal, allow: decision.resolve };
    this.#pending = pending;
    signal.addEventListener("abort", abort, { once: true });
    try {
      this.onChange();
      await decision.promise;
      signal.throwIfAborted();
      return await this.provider.generate({
        ...request,
        signal,
        messages: preview.messages,
        config: preview.config,
      });
    } finally {
      signal.removeEventListener("abort", abort);
      if (this.#pending === pending) {
        this.#pending = undefined;
        this.onChange();
      }
    }
  }
}
