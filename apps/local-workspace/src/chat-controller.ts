import { randomUUID } from "node:crypto";
import { isModelPortError } from "@lorelum/judge-runtime";
import { ProviderTransportError } from "@lorelum/provider-openai-compatible";
import {
  approvalRequestId,
  type ConfiguredSelection,
  type Emit,
  type ModelSelection,
  type ResetReason,
} from "./controller-context.js";
import type { TaskRun } from "./task-stop.js";
import type { WorkspaceCommand } from "./workspace-actions.js";
import {
  type ChatMessage,
  type OrdinaryTurn,
  type ReviewProgress,
  WorkspaceRejection,
  type WorkspaceState,
} from "./workspace-contract.js";

type ChatCommand = Extract<WorkspaceCommand, { action: `chat.${string}` }>;
interface ChatDependencies {
  requireModel(): ModelSelection;
  requireConfiguredSelection(id: string): ConfiguredSelection;
  turnId(id: string | undefined): string;
  refuseSecrets(value: unknown): void;
  safeText(text: string): string;
  emit: Emit;
}

type Preview = {
  identity: string;
  model: ConfiguredSelection;
  messages: readonly ChatMessage[];
  requestId: string | null;
};
type ActiveChat = {
  run: TaskRun;
  actionId: string;
  controller: AbortController;
  turn: OrdinaryTurn | undefined;
};

const CONNECTION_TEST_MESSAGE = "连接检查：请回复“连接成功”。";
const MAX_CHAT_TURNS = 40;

function validateMessages(messages: readonly ChatMessage[]): void {
  if (!messages.length) throw new WorkspaceRejection("Chat messages must be a nonempty array");
  if (messages.at(-1)?.role !== "user")
    throw new WorkspaceRejection("Chat must end with a user message");
}

export function newProgress(): ReviewProgress {
  return {
    startedAt: Date.now(),
    githubRequests: 0,
    githubPending: 0,
    modelRequests: 0,
    modelPending: false,
    operations: [],
  };
}

export function chatFailureMessage(error: unknown): string {
  if (!isModelPortError(error)) return "模型请求失败：宿主未能完成请求。";
  switch (error.code) {
    case "http_error": {
      const status = error.httpStatus;
      const detail =
        status === 401 || status === 403
          ? "请检查 API 密钥是否有效，以及令牌是否有权调用该模型。"
          : status === 404 || status === 405
            ? "请检查 API Base URL 和模型名。地址需包含服务商要求的前缀（如 /v1），不要附加 /chat/completions。"
            : status === 429
              ? "请检查请求限额、账户配额或稍后重试。"
              : status !== undefined && status >= 500
                ? "模型服务或网关处理失败，请检查服务状态。"
                : "请检查模型名、请求配置和账户状态。";
      return `模型服务拒绝或无法完成请求（HTTP ${status ?? "未知"}）：${detail}`;
    }
    case "network_error":
    case "timeout": {
      const detail = error instanceof ProviderTransportError ? `（${error.message}）` : "";
      return error.code === "timeout"
        ? `模型连接或请求超时${detail}。`
        : `模型请求未收到 HTTP 响应${detail}。`;
    }
    case "invalid_response":
      return "无法读取完整的模型响应：请检查内容是否为兼容的 JSON、传输是否中断，以及响应正文是否超过 4 MiB。";
    case "empty_response":
      return "模型服务返回了空回复：请检查模型是否支持文本聊天。";
    case "invalid_endpoint":
    case "unsupported_config":
      return "模型请求配置无效或不受支持：请检查 API Base URL 与模型配置。";
    case "cancelled":
      return "模型请求已取消。";
    default:
      return "模型请求失败：宿主未能完成请求。";
  }
}

function finishTurn(turn: OrdinaryTurn, status: Exclude<OrdinaryTurn["status"], "running">): void {
  turn.status = status;
  turn.progress.endedAt = Date.now();
  turn.progress.modelPending = false;
  const operation = turn.progress.operations[0];
  if (operation) {
    operation.status = status;
    operation.durationMs = Math.max(0, turn.progress.endedAt - operation.startedAt);
  }
}

export class ChatController {
  readonly #turns: OrdinaryTurn[] = [];
  #preview: Preview | undefined;
  #active: ActiveChat | undefined;
  #generation = 0;
  #status: WorkspaceState["chat"]["status"] = "idle";

  constructor(private readonly deps: ChatDependencies) {}

  get run(): TaskRun | null {
    return this.#active?.run ?? null;
  }

  hasTurn(id: string): boolean {
    return this.#turns.some((turn) => turn.id === id);
  }

  view(): Pick<WorkspaceState, "chat" | "chatTurns" | "chatDisclosure"> {
    const preview = this.#preview;
    return {
      chat: { status: this.#status },
      chatTurns: this.#turns,
      chatDisclosure: preview
        ? {
            identity: preview.identity,
            recipient: preview.model.recipient,
            mode: "configured",
            request: { messages: preview.messages, config: preview.model.config },
            authorized: preview.requestId !== null,
          }
        : null,
    };
  }

  reset(reason: ResetReason): void {
    if (reason === "modelChanged" && this.deps.requireModel().mode === "configured")
      this.#status = "idle";
    this.invalidate();
  }

  invalidate(): void {
    this.#generation++;
    this.#preview = undefined;
    const active = this.#active;
    if (!active) return;
    if (active.turn) finishTurn(active.turn, "cancelled");
    this.#active = undefined;
    this.#status = "idle";
    active.controller.abort();
    this.deps.emit("model", "result", "cancelled", active.actionId);
  }

  #replaceCurrent(): void {
    const generation = this.#generation + 1;
    this.invalidate();
    // Publishing cancellation can synchronously start a newer request or reset the session.
    if (this.#generation !== generation) throw new WorkspaceRejection("Chat was superseded");
  }

  #withHistory(model: ConfiguredSelection, message: ChatMessage): ChatMessage[] {
    const messages: ChatMessage[] = [];
    for (const turn of this.#turns) {
      if (
        turn.selectionId === model.selectionId &&
        turn.status === "completed" &&
        turn.reply !== null
      )
        messages.push(
          { role: "user", content: turn.userText },
          { role: "assistant", content: turn.reply },
        );
    }
    messages.push(message);
    return messages;
  }

  execute({ action, payload }: ChatCommand): void | Promise<void> {
    switch (action) {
      case "chat.preview": {
        const model = this.deps.requireModel();
        if (model.mode !== "configured")
          throw new WorkspaceRejection("Offline model does not support chat");
        const { messages } = payload;
        validateMessages(messages);
        this.deps.refuseSecrets(messages);
        if (messages.length !== 1 || messages[0]?.content !== CONNECTION_TEST_MESSAGE)
          throw new WorkspaceRejection(
            "Chat preview is only available for the fixed connection test",
          );
        this.#replaceCurrent();
        const identity = randomUUID();
        this.#preview = { identity, model, messages, requestId: null };
        this.deps.emit("model", "proposed", "proposed", identity);
        return;
      }
      case "chat.authorize": {
        const preview = this.#preview;
        if (
          !preview ||
          preview.identity !== payload.identity ||
          preview.requestId !== null ||
          preview.model !== this.deps.requireModel()
        )
          throw new WorkspaceRejection("Disclosure preview does not match");
        preview.requestId = approvalRequestId(payload);
        this.deps.emit("model", "authorization", "allowed", preview.identity);
        return;
      }
      case "chat.generate": {
        const preview = this.#preview;
        if (
          !preview?.requestId ||
          preview.requestId !== payload.requestId ||
          preview.identity !== payload.identity ||
          preview.model !== this.deps.requireModel()
        )
          throw new WorkspaceRejection("Explicit authorization of this disclosure is required");
        return this.#generate(preview.model, preview.messages, preview.identity, preview.requestId);
      }
      case "chat.send": {
        const model = this.deps.requireConfiguredSelection(payload.selectionId);
        const { messages, includeRetainedContext } = payload;
        validateMessages(messages);
        if (includeRetainedContext && messages.length !== 1)
          throw new WorkspaceRejection("Retained chat context requires a single user message");
        this.deps.refuseSecrets(messages);
        const id = this.deps.turnId(payload.turnId);
        const turn: OrdinaryTurn = {
          id,
          selectionId: model.selectionId,
          userText: messages[messages.length - 1]!.content,
          reply: null,
          status: "running",
          progress: newProgress(),
        };
        return this.#generate(model, messages, id, id, turn, includeRetainedContext);
      }
      case "chat.dismissPreview": {
        const preview = this.#preview;
        if (
          !preview ||
          preview.identity !== payload.identity ||
          (payload.requestId !== undefined && preview.requestId !== payload.requestId)
        )
          throw new WorkspaceRejection("Disclosure preview does not match");
        this.invalidate();
        this.deps.emit("model", "authorization", "denied", preview.identity);
        return;
      }
      case "chat.cancel":
        if (this.run?.identity !== payload.identity)
          throw new WorkspaceRejection("No matching chat to cancel");
        this.invalidate();
        return;
      default:
        return action satisfies never;
    }
  }

  async #generate(
    model: ConfiguredSelection,
    messages: readonly ChatMessage[],
    actionId: string,
    requestId: string,
    turn?: OrdinaryTurn,
    includeRetainedContext = false,
  ): Promise<void> {
    this.#replaceCurrent();
    const run = { identity: randomUUID(), requestId };
    const controller = new AbortController();
    this.#active = { run, actionId, controller, turn };
    this.#status = "running";
    if (turn) {
      if (this.#turns.length === MAX_CHAT_TURNS) this.#turns.shift();
      this.#turns.push(turn);
      if (includeRetainedContext) messages = this.#withHistory(model, messages[0]!);
    }
    this.deps.emit("model", "started", "started", actionId);
    try {
      controller.signal.throwIfAborted();
      if (turn) {
        turn.progress.modelRequests++;
        turn.progress.modelPending = true;
        turn.progress.operations.push({
          id: 1,
          kind: "model",
          label: `model.generate(${model.config.model})`,
          startedAt: Date.now(),
          status: "running",
        });
      }
      const response = await model.model.generate({
        runId: run.identity,
        stepIndex: 0,
        messages,
        tools: [],
        config: model.config,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      if (response.kind !== "message")
        throw new WorkspaceRejection("Configured model request failed");
      if (turn) {
        turn.reply = this.deps.safeText(response.content);
        finishTurn(turn, "completed");
      }
      this.#status = "completed";
      this.#active = undefined;
      this.deps.emit("model", "result", "completed", actionId);
    } catch (error) {
      if (controller.signal.aborted) throw new WorkspaceRejection("Chat was superseded");
      const message = this.deps.safeText(chatFailureMessage(error));
      if (turn) {
        turn.reply = message;
        const operation = turn.progress.operations[0];
        if (operation && isModelPortError(error) && error.httpStatus !== undefined)
          operation.httpStatus = error.httpStatus;
        finishTurn(turn, "failed");
      }
      this.#status = "failed";
      this.#active = undefined;
      this.deps.emit("model", "result", "failed", actionId, "error");
      throw new WorkspaceRejection(message);
    }
  }
}
