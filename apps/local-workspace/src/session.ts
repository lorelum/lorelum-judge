import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { release } from "node:os";
import { isAbsolute } from "node:path";
import {
  collectCodeSources,
  type EvaluateCodeResult,
  evaluateCode,
  generateCodeSuggestions,
  type ProgramChecker,
} from "@lorelum/judge";
import type { CodeEvaluationReport, CodeSuggestionReport } from "@lorelum/judge-protocol";
import {
  codeEvaluationReportIdentity,
  identityOf,
  validateWorkflowDecision,
  validateWorkflowSessionEvent,
  type WorkflowDecision,
  type WorkflowSessionEvent,
} from "@lorelum/judge-protocol";
import {
  isModelPortError,
  type ModelGenerationConfig,
  type ModelPort,
  type ModelRequest,
} from "@lorelum/judge-runtime";
import {
  closeWorkspaceReview,
  discoverWorkspace,
  type ExecutionPermission,
  type ImplementationResult,
  type PlanningResult,
  PlanningSession,
  planningModelMessages,
  type VerificationConfiguration,
  verificationIdentity,
  workflowCandidateEvidenceId,
  workflowCheckEvidenceId,
  workflowEvidenceView,
} from "@lorelum/judge-workflow";
import {
  describeEndpoint,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  PROVIDER_ADAPTER_VERSION,
  PROVIDER_LABEL,
  ProviderTransportError,
} from "@lorelum/provider-openai-compatible";
import { createBubblewrapSandbox } from "@lorelum/runtime-bubblewrap";
import { ExecutionOwnership } from "./execution-ownership.js";
import { createConfiguredModel, createOfflineModel } from "./model.js";
import type { TaskRun } from "./task-stop.js";
import { decodeWorkspaceCommand, type WorkspaceCommand } from "./workspace-actions.js";
import {
  type ActionResult,
  type AnalysisResult,
  type ChatMessage,
  type OrdinaryTurn as ChatTurn,
  type ExecutionResultView,
  type ExecutionReviewStatus,
  type ReviewOperation,
  type ReviewProgress,
  type ReviewTurn,
  WorkspaceRejection,
  type WorkspaceState,
} from "./workspace-contract.js";
import {
  checkedBearerKey,
  containsSecret,
  projectWorkspaceState,
  refuseCredentialDisclosure,
  secretMask,
} from "./workspace-projection.js";

type HostModel = {
  readonly endpoint: string;
  readonly apiKey?: string;
  readonly config: ModelGenerationConfig;
};
type PendingDisclosure = Omit<NonNullable<WorkspaceState["disclosure"]>, "authorized"> & {
  requestId: string | null;
};
type ConfiguredSelection = {
  readonly mode: "configured";
  readonly selectionId: string;
  readonly recipient: string;
  readonly model: ModelPort;
  readonly config: ModelGenerationConfig;
  readonly endpoint: string;
  readonly offline?: never;
};
type ModelSelection =
  | ConfiguredSelection
  | {
      readonly mode: "offline";
      readonly recipient: string;
      readonly model: ModelPort;
      readonly config?: never;
      readonly offline: { readonly targetPath: string; readonly replacement: string };
    };
const CONNECTION_TEST_MESSAGE = "连接检查：请回复“连接成功”。";
const MAX_ACTION_HISTORY = 200;

function chatMessages(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  if (!messages.length) throw new WorkspaceRejection("Chat messages must be a nonempty array");
  if (messages.at(-1)?.role !== "user")
    throw new WorkspaceRejection("Chat must end with a user message");
  return messages;
}

function chatFailureMessage(error: unknown): string {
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

type ChatDisclosure = Omit<NonNullable<WorkspaceState["chatDisclosure"]>, "authorized"> & {
  requestId: string | null;
};
const emptyReview = <T = never>(): AnalysisResult<T> => ({
  status: "idle",
  report: null,
  text: null,
  issues: null,
});
const emptyEvaluation = (): WorkspaceState["evaluation"] => ({ ...emptyReview(), identity: null });
function newProgress(): ReviewProgress {
  return {
    startedAt: Date.now(),
    githubRequests: 0,
    githubPending: 0,
    modelRequests: 0,
    modelPending: false,
    operations: [],
  };
}
function finishChatTurn(turn: ChatTurn, status: Exclude<ChatTurn["status"], "running">) {
  turn.status = status;
  turn.progress.endedAt = Date.now();
  turn.progress.modelPending = false;
  const operation = turn.progress.operations[0];
  if (operation) {
    operation.status = status;
    operation.durationMs = Math.max(0, turn.progress.endedAt - operation.startedAt);
  }
}
type ActiveReview = {
  readonly run: TaskRun;
  readonly kind: "evaluation" | "suggestions";
  readonly controller: AbortController;
  readonly actionId: string;
  readonly suggestionsActionId?: string;
  readonly progress: ReviewProgress;
  retainCancelledReport?: boolean;
  modelIssue?: { code: string; message: string };
};

function skippedSuggestions(cancelled: boolean): AnalysisResult<CodeSuggestionReport> {
  return {
    ...emptyReview(),
    status: cancelled ? "cancelled" : "failed",
    issues: [
      {
        code: cancelled ? "evaluation_cancelled" : "evaluation_unusable",
        message: cancelled ? "评价已取消，未生成建议。" : "未获得可用的评价结果，未生成建议。",
      },
    ],
  };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new WorkspaceRejection("Expected a JSON object");
  return value as Record<string, unknown>;
}
function pathText(value: string): string {
  if (!value.length) throw new WorkspaceRejection("A nonempty path is required");
  if (!value.isWellFormed() || value.includes("\0"))
    throw new WorkspaceRejection("Invalid path encoding");
  if (/[\r\n]/.test(value)) throw new WorkspaceRejection("Project paths must not contain CR or LF");
  return value;
}
function approvalRequestId(data: { identity: string; requestId: string }): string {
  const { requestId } = data;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) || requestId === data.identity)
    throw new WorkspaceRejection("Invalid approval request ID");
  return requestId;
}

/** In-memory composition root. JSON proposals never become capabilities without a separate decision. */
export class SessionRouter {
  readonly #id = randomUUID();
  #hostModel: HostModel | undefined;
  readonly #secrets = new Set<string>();
  readonly #listeners = new Set<(event: WorkflowSessionEvent) => void>();
  #sequence = 0;
  #generation = 0;
  readonly #reviewTurns: ReviewTurn[] = [];
  readonly #chatTurns: ChatTurn[] = [];
  readonly #resources = new ExecutionOwnership();
  #sandboxAvailable: boolean | null = null;
  #model: ModelSelection | undefined;
  #plan: { session: PlanningSession; workspaceIdentity: string | undefined } | undefined;
  #disclosure: PendingDisclosure | undefined;
  #chatDisclosure: ChatDisclosure | undefined;
  #evaluation = emptyEvaluation();
  #suggestions: AnalysisResult<CodeSuggestionReport> = emptyReview();
  #review: ActiveReview | undefined;
  #chatModel: ConfiguredSelection | undefined;
  #chatStatus: "idle" | "running" | "completed" | "failed" = "idle";
  #activeChat: { run: TaskRun; actionId: string; controller: AbortController } | undefined;
  #planning: { run: TaskRun; controller: AbortController } | undefined;
  #rejectedLifecycleEvents = 0;
  readonly #actions = new Map<
    string,
    { event: WorkflowSessionEvent; path?: string; commandIndex?: number }
  >();
  readonly #pendingWork = new Set<Promise<unknown>>();
  #closed = false;
  readonly #githubToken: string | undefined;

  constructor(
    options: { readonly configuredModel?: HostModel; readonly githubToken?: string } = {},
  ) {
    if (options.githubToken) {
      this.#githubToken = checkedBearerKey(options.githubToken);
      this.#secrets.add(options.githubToken).add(this.#githubToken);
    }
    this.#hostModel = options.configuredModel
      ? structuredClone(options.configuredModel)
      : undefined;
    const key = this.#hostModel?.apiKey;
    if (key) this.#secrets.add(key).add(checkedBearerKey(key));
  }

  async #pullRequestRepositories(url: string, signal: AbortSignal, request = fetch) {
    const [, owner, repo, , number] = new URL(url).pathname.split("/");
    const repository = `${owner}/${repo}`;
    try {
      const headers = new Headers({ Accept: "application/vnd.github+json" });
      if (this.#githubToken) headers.set("Authorization", `Bearer ${this.#githubToken}`);
      const response = await request(`https://api.github.com/repos/${repository}/pulls/${number}`, {
        headers,
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        const status = response.status;
        const reset = response.headers.get("x-ratelimit-reset");
        const limited = response.headers.get("x-ratelimit-remaining") === "0";
        const retryAfter = reset && /^\d{1,10}$/.test(reset) ? Number(reset) * 1000 : 0;
        await response.body?.cancel();
        const resetTime = retryAfter ? `（${new Date(retryAfter).toISOString()}）` : "";
        return {
          error:
            limited && (status === 403 || status === 429)
              ? `GitHub API 配额已用完${resetTime}。`
              : `GitHub 无法读取 PR（HTTP ${status}）。`,
        };
      }
      const metadata = object(await response.json());
      const base = object(object(metadata.base).repo);
      const head = object(object(metadata.head).repo);
      if (this.#githubToken && (base.private !== false || head.private !== false))
        return { error: "只支持公开 PR，且基础仓库和来源仓库均须公开。" };
      if (
        typeof base.full_name !== "string" ||
        base.full_name.toLowerCase() !== repository.toLowerCase() ||
        typeof head.full_name !== "string" ||
        !/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(head.full_name)
      )
        return { error: "无法核验 PR 的基础仓库与来源仓库。" };
      return { repositories: [repository, head.full_name] };
    } catch {
      return { error: "无法连接 GitHub 或读取 PR 元数据。" };
    }
  }

  #safeText(value: string): string {
    return secretMask(this.#secrets)(value);
  }
  #actionId(kind: string, internalId?: string): string {
    return createHash("sha256")
      .update(`${this.#id}\0${kind}\0${internalId ?? kind}`)
      .digest("hex");
  }
  #emit(
    kind: string,
    stage: string,
    status: string,
    internalId?: string,
    reason: WorkflowSessionEvent["reason"] = null,
    details?: { path?: string; commandIndex?: number },
  ): void {
    const actionKind: WorkflowSessionEvent["actionKind"] =
      kind === "read" ||
      kind === "write" ||
      kind === "command" ||
      kind === "model" ||
      kind === "check" ||
      kind === "review"
        ? kind
        : "unknown";
    const terminal = kind === "terminal";
    const projectedStatus =
      kind === "check" && stage === "result" && status === "completed"
        ? "passed"
        : status === "created"
          ? "completed"
          : status;
    const projectedStage = terminal
      ? "terminal"
      : (kind === "check" || kind === "review") &&
          stage === "result" &&
          (projectedStatus === "passed" ||
            projectedStatus === "failed" ||
            projectedStatus === "cancelled" ||
            projectedStatus === "timed_out" ||
            projectedStatus === "truncated" ||
            projectedStatus === "unavailable" ||
            projectedStatus === "unknown")
        ? "check"
        : stage;
    const event = {
      schema: "workflow-session-event/v1",
      sessionId: this.#id,
      sequence: this.#sequence + 1,
      stage: projectedStage,
      actionId: terminal ? null : this.#actionId(kind, internalId),
      actionKind: terminal ? null : actionKind,
      status: projectedStatus,
      reason,
    };
    const checked = validateWorkflowSessionEvent(event);
    if (!checked.ok) {
      this.#rejectedLifecycleEvents++;
      return;
    }
    this.#sequence++;
    const id = checked.value.actionId;
    if (id !== null) {
      const previous = this.#actions.get(id);
      if (previous) this.#actions.delete(id);
      else if (this.#actions.size === MAX_ACTION_HISTORY)
        this.#actions.delete(this.#actions.keys().next().value!);
      this.#actions.set(id, { ...previous, ...details, event: checked.value });
    }
    for (const listener of this.#listeners) {
      try {
        listener(checked.value);
      } catch {
        /* observers cannot affect authority */
      }
    }
  }
  subscribe(listener: (event: WorkflowSessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  snapshot(): WorkspaceState {
    return this.#snapshot(this.#secrets);
  }
  #snapshot(secrets: ReadonlySet<string>): WorkspaceState {
    const model = this.#model;
    const planning = this.#disclosure;
    const chat = this.#chatDisclosure;
    return projectWorkspaceState(
      {
        sessionId: this.#id,
        sequence: this.#sequence,
        workspace: this.#resources.workspace,
        diagnostics: {
          rejectedLifecycleEvents: this.#rejectedLifecycleEvents,
          platform: process.platform,
          secureDiscovery: this.#resources.workspace ? "passed" : "not_checked",
          bubblewrap:
            this.#sandboxAvailable === null
              ? "not_checked"
              : this.#sandboxAvailable
                ? "present"
                : "unavailable",
          isolation: "not_checked_until_execution",
        },
        model: !model
          ? null
          : model.mode === "configured"
            ? {
                mode: model.mode,
                selectionId: model.selectionId,
                recipient: model.recipient,
                config: model.config,
              }
            : { mode: model.mode, recipient: model.recipient, config: null },
        planningSessionIdentity: this.#plan?.session.sessionIdentity ?? null,
        plan: this.#plan?.session.review() ?? null,
        planningRunning: !!this.#planning,
        activeRuns: {
          chat: this.#activeChat?.run ?? null,
          review: this.#review?.run ?? null,
          planning: this.#planning?.run ?? null,
        },
        disclosure: planning
          ? {
              identity: planning.identity,
              recipient: planning.recipient,
              mode: planning.mode,
              request: planning.request,
              instructions: planning.instructions,
              ...(planning.resolution ? { resolution: planning.resolution } : {}),
              authorized: planning.requestId !== null,
            }
          : null,
        chatDisclosure: chat
          ? {
              identity: chat.identity,
              recipient: chat.recipient,
              mode: chat.mode,
              request: chat.request,
              authorized: chat.requestId !== null,
            }
          : null,
        executionDisclosure: this.#resources.disclosure,
        chat: {
          messages:
            this.#model?.mode === "configured"
              ? this.#retainedMessages(this.#model.selectionId)
              : [],
          status: this.#chatStatus,
        },
        evaluation: this.#evaluation,
        suggestions: this.#suggestions,
        reviewProgress: this.#reviewTurns.at(-1)?.progress ?? null,
        reviewTurns: this.#reviewTurns,
        chatTurns: this.#chatTurns,
        execution: {
          ...this.#resources.view(),
          actions: [...this.#actions.values()],
        },
      },
      secrets,
    );
  }
  #startPlanning(requestId: string) {
    const operation = {
      run: { identity: randomUUID(), requestId },
      controller: new AbortController(),
    };
    this.#planning = operation;
    this.#emit("planning", "started", "started", operation.run.identity);
    return operation;
  }
  #stopPlanning(): void {
    const operation = this.#planning;
    if (!operation) return;
    this.#planning = undefined;
    operation.controller.abort();
    this.#emit("planning", "result", "cancelled", operation.run.identity);
  }
  #retainedMessages(selectionId: string): ChatMessage[] {
    const messages: ChatMessage[] = [];
    for (const turn of this.#chatTurns) {
      if (turn.selectionId === selectionId && turn.status === "completed" && turn.reply !== null)
        messages.push(
          { role: "user", content: turn.userText },
          { role: "assistant", content: turn.reply },
        );
    }
    return messages;
  }
  #invalidateChat(): void {
    const turn = this.#chatTurns.at(-1);
    if (turn?.status === "running") finishChatTurn(turn, "cancelled");
    const active = this.#activeChat;
    this.#activeChat = undefined;
    active?.controller.abort();
    this.#chatDisclosure = undefined;
    this.#chatModel = undefined;
    if (this.#chatStatus === "running") this.#chatStatus = "idle";
    if (active) this.#emit("model", "result", "cancelled", active.actionId);
  }
  #invalidate(preserveReviewedPlan = false): void {
    this.#generation++;
    this.#cancelReview();
    this.#review = undefined;
    this.#invalidateChat();
    this.#resources.abandonExecution();
    this.#stopPlanning();
    this.#disclosure = undefined;
    if (!preserveReviewedPlan) this.#plan?.session.revokeModelDisclosure();
  }
  #selectConfigured(hostModel: HostModel): void {
    const rawKey = hostModel.apiKey;
    const secret = rawKey === undefined ? undefined : checkedBearerKey(rawKey);
    const selected = createConfiguredModel({
      endpoint: hostModel.endpoint,
      config: hostModel.config,
      ...(secret === undefined ? {} : { apiKey: secret }),
    });
    const protectedKeys = secret ? [...this.#secrets, secret] : [...this.#secrets];
    let recipient = selected.recipient;
    for (;;) {
      if (protectedKeys.some((key) => recipient.includes(key)))
        throw new WorkspaceRejection("Model recipient or configuration cannot be safely displayed");
      const decoded = recipient.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return part.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
            String.fromCharCode(Number.parseInt(hex, 16)),
          );
        }
      });
      if (decoded === recipient) break;
      recipient = decoded;
    }
    if (protectedKeys.some((key) => containsSecret(selected.config, key)))
      throw new WorkspaceRejection("Model recipient or configuration cannot be safely displayed");
    const model: ModelPort = {
      generate: async (request) => {
        request.signal.throwIfAborted();
        refuseCredentialDisclosure(request, this.#secrets);
        return selected.model.generate(request);
      },
    };
    this.#invalidate();
    if (rawKey && secret) this.#secrets.add(rawKey).add(secret);
    this.#hostModel = hostModel;
    this.#chatStatus = "idle";
    this.#model = {
      mode: "configured",
      selectionId: randomUUID(),
      endpoint: hostModel.endpoint,
      ...selected,
      model,
    };
  }
  #cancelReview(preserveResult = false): void {
    const review = this.#review;
    if (!review) return;
    this.#review = undefined;
    review.retainCancelledReport = preserveResult;
    review.controller.abort();
    review.progress.endedAt = Date.now();
    for (const operation of review.progress.operations)
      if (operation.status === "running") {
        operation.durationMs = Math.max(0, review.progress.endedAt - operation.startedAt);
        operation.status = "cancelled";
      }
    if (review.kind === "evaluation") {
      this.#evaluation.status = "cancelled";
      if (review.suggestionsActionId) {
        this.#suggestions = skippedSuggestions(true);
        const turn = this.#reviewTurns.at(-1);
        if (turn) turn.suggestions = this.#suggestions;
      }
    } else this.#suggestions.status = "cancelled";
    this.#emit("model", "result", "cancelled", review.actionId);
    if (review.suggestionsActionId)
      this.#emit("model", "result", "cancelled", review.suggestionsActionId);
  }
  #startReview(
    selected: ConfiguredSelection,
    input:
      | {
          target: string | { kind: "snippet"; text: string };
          request?: string;
          includeSuggestions: boolean;
        }
      | { evaluation: CodeEvaluationReport },
    userText: string,
    turnId: string,
  ): void {
    if (this.#review || this.#resources.running || this.#planning)
      throw new WorkspaceRejection("Another background operation is running");
    const config = selected.config;
    const { model: modelName, ...decoding } = config;
    const method = {
      kind: "llm" as const,
      provider: {
        protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
        adapterVersion: PROVIDER_ADAPTER_VERSION,
      },
      endpointIdentity: describeEndpoint(selected.endpoint).identity,
      model: { provider: PROVIDER_LABEL, name: modelName },
      ...(Object.keys(decoding).length ? { decoding } : {}),
    };
    this.#invalidate();
    this.#plan = undefined;
    const controller = new AbortController();
    const signal = controller.signal;
    const progress = newProgress();
    const beginOperation = (kind: ReviewOperation["kind"], label: string): ReviewOperation => {
      const operation: ReviewOperation = {
        id: progress.githubRequests + progress.modelRequests,
        kind,
        label,
        startedAt: Date.now(),
        status: "running",
      };
      if (progress.operations.length === 100) progress.operations.shift();
      progress.operations.push(operation);
      return operation;
    };
    const fetchGitHub: typeof fetch = Object.assign(
      async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
        progress.githubRequests++;
        progress.githubPending++;
        const request = url instanceof Request ? url : undefined;
        const target = new URL(request?.url ?? String(url));
        const method = options?.method ?? request?.method ?? "GET";
        // Only project pagination and tree traversal options, never headers or arbitrary query data.
        const query = new URLSearchParams();
        for (const key of ["page", "per_page", "recursive"]) {
          const value = target.searchParams.get(key);
          if (value !== null && /^\d+$/.test(value)) query.set(key, value);
        }
        const operation = beginOperation(
          "github",
          `${method} ${target.pathname}${query.size ? `?${query}` : ""}`,
        );
        try {
          const response = await fetch(url, options);
          operation.httpStatus = response.status;
          if (operation.status === "running")
            operation.status = response.ok ? "completed" : "failed";
          return response;
        } catch (error) {
          operation.status = signal.aborted ? "cancelled" : "failed";
          throw error;
        } finally {
          operation.durationMs ??= Math.max(0, Date.now() - operation.startedAt);
          progress.githubPending--;
        }
      },
      { preconnect: fetch.preconnect },
    );
    const review: ActiveReview = {
      run: { identity: randomUUID(), requestId: turnId },
      controller,
      kind: "target" in input ? "evaluation" : "suggestions",
      actionId: turnId,
      progress,
      ...("target" in input && input.includeSuggestions
        ? { suggestionsActionId: randomUUID() }
        : {}),
    };
    this.#review = review;
    if (review.kind === "evaluation") {
      this.#evaluation = { ...emptyEvaluation(), status: "running" };
      this.#suggestions = emptyReview();
    } else this.#suggestions = { ...emptyReview(), status: "running" };
    const turn: ReviewTurn = {
      id: review.actionId,
      userText,
      kind: review.kind,
      progress,
      evaluation: review.kind === "evaluation" ? this.#evaluation : null,
      suggestions: review.kind === "suggestions" ? this.#suggestions : null,
    };
    if (this.#reviewTurns.length === 40) this.#reviewTurns.shift();
    this.#reviewTurns.push(turn);
    let queue = Promise.resolve();
    const model: ModelPort = {
      generate: (modelRequest) => {
        const phase = this.#review;
        const run = async () => {
          if (
            signal.aborted ||
            modelRequest.signal.aborted ||
            phase?.controller !== controller ||
            this.#review !== phase ||
            this.#model !== selected
          )
            throw new WorkspaceRejection("Review cancelled");
          progress.modelRequests++;
          progress.modelPending = true;
          const stage =
            phase.kind === "suggestions"
              ? "生成修改建议"
              : modelRequest.runId.startsWith("code-preparation-")
                ? `准备证据（第 ${modelRequest.stepIndex + 1} 轮）`
                : "正式评价";
          const operation = beginOperation("model", `model.generate(${modelName}) · ${stage}`);
          try {
            const response = await selected.model.generate({
              ...modelRequest,
              signal: AbortSignal.any([signal, modelRequest.signal]),
            });
            if (operation.status === "running") operation.status = "completed";
            return response;
          } catch (error) {
            operation.status = signal.aborted ? "cancelled" : "failed";
            if (isModelPortError(error) && error.httpStatus !== undefined)
              operation.httpStatus = error.httpStatus;
            if (this.#review === phase && !controller.signal.aborted) {
              if (isModelPortError(error))
                phase.modelIssue = { code: error.code, message: chatFailureMessage(error) };
              else if (
                error instanceof WorkspaceRejection &&
                error.code === "credential_disclosure_refused"
              )
                phase.modelIssue = {
                  code: "credential_disclosure_refused",
                  message: "评价或建议材料包含模型凭据，已阻止发送。",
                };
            }
            throw error;
          } finally {
            operation.durationMs ??= Math.max(0, Date.now() - operation.startedAt);
            progress.modelPending = false;
          }
        };
        const result = queue.then(run);
        queue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    };
    const ports = { model, method, signal, allowModelDisclosure: true };
    const emitResult = (state: AnalysisResult, actionId: string) =>
      this.#emit(
        "model",
        "result",
        state.status === "cancelled" || state.status === "failed" ? state.status : "completed",
        actionId,
      );
    const settle = async <T extends CodeEvaluationReport | CodeSuggestionReport>(
      phase: ActiveReview,
      work: () => Promise<
        Extract<EvaluateCodeResult, { ok: false }> | { ok: true; value: T; text: string }
      >,
      publish: (state: AnalysisResult<T>) => void | Promise<void>,
    ) => {
      if (this.#review !== phase || this.#model !== selected || signal.aborted) return;
      let state: AnalysisResult<T>;
      try {
        const result = await work();
        state = result.ok
          ? { status: result.value.status, report: result.value, text: result.text, issues: null }
          : { status: "failed", report: null, text: null, issues: result.issues };
      } catch {
        state = {
          ...emptyReview(),
          status: "failed",
          issues: [
            {
              code: "review_failed",
              message:
                phase.kind === "evaluation"
                  ? "评价未完成，请检查模型配置和来源。"
                  : "建议未完成，请检查模型配置。",
            },
          ],
        };
      }
      const { modelIssue } = phase;
      if (modelIssue && (state.status === "failed" || state.status === "partial"))
        state.issues = [...(state.issues ?? []), modelIssue];
      if (!this.#closed && this.#model === selected) await publish(state);
    };
    const runSuggestions = (phase: ActiveReview, evaluation: CodeEvaluationReport) =>
      settle(
        phase,
        () => generateCodeSuggestions({ evaluation }, ports),
        (state) => {
          if (signal.aborted || this.#review !== phase) return;
          progress.endedAt = Date.now();
          turn.suggestions = this.#suggestions = state;
          this.#review = undefined;
          emitResult(state, phase.actionId);
        },
      );
    const publishEvaluation = async (state: AnalysisResult<CodeEvaluationReport>) => {
      const phase = review;
      if (signal.aborted) {
        // Only attach settled facts to their original record. Its cancelled status and
        // null identity remain final, even if another evaluation now owns the session.
        if (
          phase.retainCancelledReport &&
          state.report &&
          turn.evaluation &&
          this.#reviewTurns.includes(turn)
        ) {
          turn.evaluation.report = state.report;
          turn.evaluation.text = state.text;
          turn.evaluation.issues = state.issues;
          emitResult(turn.evaluation, phase.actionId);
        }
        return;
      }
      if (this.#review !== phase) return;
      const evaluation = state.report;
      const identity =
        evaluation?.result &&
        (state.status === "completed" || state.status === "partial") &&
        evaluation.source.items.some((item) => item.role === "target")
          ? codeEvaluationReportIdentity(evaluation)
          : null;
      this.#evaluation = {
        ...state,
        identity: identity?.ok ? identity.identity : null,
      };
      turn.evaluation = this.#evaluation;
      const suggestionsActionId = phase.suggestionsActionId;
      const next: ActiveReview | undefined =
        suggestionsActionId && this.#evaluation.identity && evaluation
          ? {
              kind: "suggestions",
              run: phase.run,
              actionId: suggestionsActionId,
              controller,
              progress,
            }
          : undefined;
      this.#review = next;
      if (!next) progress.endedAt = Date.now();
      let suggestionState: AnalysisResult<CodeSuggestionReport> | undefined;
      if (suggestionsActionId) {
        suggestionState = next
          ? { ...emptyReview(), status: "running" }
          : skippedSuggestions(state.status === "cancelled");
        turn.suggestions = this.#suggestions = suggestionState;
      }
      emitResult(state, phase.actionId);
      if (next && evaluation && this.#review === next && !controller.signal.aborted) {
        this.#emit("model", "started", "started", next.actionId);
        await runSuggestions(next, evaluation);
      } else if (suggestionsActionId && suggestionState && !next) {
        emitResult(suggestionState, suggestionsActionId);
      }
    };

    this.#emit("model", "started", "started", review.actionId);
    if ("evaluation" in input) {
      void this.#track(runSuggestions(review, input.evaluation));
      return;
    }
    const { target, request } = input;
    void this.#track(
      settle(
        review,
        async () => {
          let repositories: string[] | undefined;
          if (typeof target === "string") {
            const source = await this.#pullRequestRepositories(target, signal, fetchGitHub);
            if (!source.repositories)
              return {
                ok: false,
                issues: [
                  { path: "$.target", code: "github_pr_unavailable", message: source.error },
                ],
              };
            repositories = source.repositories;
          }
          return evaluateCode(
            { target, ...(request === undefined ? {} : { request }) },
            {
              ...ports,
              ...(repositories
                ? {
                    limits: { evidenceBudget: 112_000 },
                    sources: {
                      github: {
                        repositories,
                        fetch: fetchGitHub,
                        ...(this.#githubToken ? { token: this.#githubToken } : {}),
                      },
                    },
                  }
                : {}),
            },
          );
        },
        publishEvaluation,
      ),
    );
  }
  #turnId(value: string | undefined): string {
    if (value === undefined) return randomUUID();
    if (
      !/^[a-zA-Z0-9_-]{1,128}$/.test(value) ||
      this.#reviewTurns.some((turn) => turn.id === value) ||
      this.#chatTurns.some((turn) => turn.id === value)
    )
      throw new WorkspaceRejection("Invalid or duplicate turn ID");
    return value;
  }
  #requirePlan(): PlanningSession {
    if (!this.#plan) throw new WorkspaceRejection("Create a planning session first");
    const { session, workspaceIdentity } = this.#plan;
    if (
      workspaceIdentity !== undefined &&
      workspaceIdentity !== this.#resources.workspace?.identity
    )
      throw new WorkspaceRejection("Plan or workspace is not current");
    return session;
  }
  #requireModel(): ModelSelection {
    if (!this.#model) throw new WorkspaceRejection("Select a model first");
    return this.#model;
  }
  #requireConfiguredSelection(selectionId: string): ConfiguredSelection {
    const model = this.#requireModel();
    if (model.mode !== "configured") throw new WorkspaceRejection("Configured model is required");
    if (model.selectionId !== selectionId)
      throw new WorkspaceRejection("Model selection does not match");
    return model;
  }
  #unwrap<T>(result: PlanningResult<T>): T {
    if (!result.ok) {
      const error = result.error;
      if (error.kind === "model" && isModelPortError(error.error)) {
        throw new WorkspaceRejection("Configured model request failed");
      }
      throw new WorkspaceRejection("Planning failed: invalid input or planning state");
    }
    return result.value;
  }
  #projectResult(
    identity: string,
    result: ImplementationResult,
    permission: ExecutionPermission,
    terminalReason: WorkflowSessionEvent["reason"],
    observedReviewStatus: ExecutionReviewStatus,
  ): ExecutionResultView {
    const reason = (value: string | null | undefined): string | null => {
      if (!value) return null;
      if (terminalReason === "permission_denied" && value === "Model disclosure denied")
        return "authorization_denied";
      const lower = value
        .toLowerCase()
        .replace(/^authorization(?:, budget, or review| or budget):\s*/, "");
      if (lower.includes("permission revoked, expired, cancelled or plan changed")) {
        if (terminalReason === "expired") return "expired";
        if (terminalReason === "precondition_changed") return "precondition_changed";
        return "cancelled_or_revoked";
      }
      if (lower.includes("invalid authorization record")) return "verification_unavailable";
      if (lower.includes("expir")) return "expired";
      if (lower.includes("revok") || lower.includes("cancel") || lower.includes("abort"))
        return "cancelled_or_revoked";
      if (lower.includes("budget") || lower.includes("limit") || lower.includes("timed"))
        return "budget_or_timeout";
      if (
        lower.includes("workspace") ||
        lower.includes("precondition") ||
        lower.includes("changed")
      )
        return "precondition_changed";
      if (lower.includes("authoriz") || lower.includes("permission")) return "authorization_denied";
      if (lower.includes("review") || lower.includes("evidence") || lower.includes("verification"))
        return "verification_unavailable";
      return "error_or_unavailable";
    };
    const source = result.records?.report;
    const report: NonNullable<ExecutionResultView["report"]> = {
      candidateIdentity: source?.candidateIdentity ?? null,
      quality: result.detailReport?.quality ?? "unknown",
      checks: result.evidence?.completeness ?? source?.checks ?? "incomplete",
      enforcement: source?.enforcement ?? "unknown",
      diff: null,
      diffUnavailable:
        result.diff.status === "available"
          ? "Explicit local diff reveal required"
          : "Candidate diff unavailable",
    };
    const review = result.evidence?.review;
    let reviewStatus = observedReviewStatus;
    if (review?.ok) {
      const { completeness } = review.value;
      reviewStatus = completeness === "complete" ? "completed" : completeness;
    } else if (review) reviewStatus = "failed";
    const evidence: ExecutionResultView["evidence"] = result.evidence
      ? {
          candidateIdentity: result.evidence.candidateIdentity,
          candidateEvidenceAvailable: result.evidence.candidateEvidenceAvailable,
          checks: result.evidence.checks.map(({ spec, result: observation, error }) => ({
            spec,
            result: {
              ...observation,
              stdout: permission.disclosures.includes("command-output") ? observation.stdout : null,
              stderr: permission.disclosures.includes("command-output") ? observation.stderr : null,
            },
            error: reason(error),
          })),
          review: result.evidence.review?.ok ? result.evidence.review : null,
          gate: result.evidence.gate?.ok ? result.evidence.gate : null,
          completeness: result.evidence.completeness,
          enforcement: result.evidence.enforcement,
          stopReason: reason(result.evidence.stopReason),
          reviewStatus,
          gateStatus:
            result.evidence.gate === null
              ? "unavailable"
              : result.evidence.gate.ok
                ? "completed"
                : "failed",
          usage: result.evidence.usage,
        }
      : null;
    return {
      identity,
      status: result.status,
      reason: result.status === "completed" ? null : reason(result.reason),
      workspaceRoot: null,
      usage: result.usage,
      evidence,
      report,
    };
  }
  #track<T>(work: Promise<T>): Promise<T> {
    this.#pendingWork.add(work);
    return work.finally(() => this.#pendingWork.delete(work));
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    this.#invalidate();
    await Promise.allSettled(this.#pendingWork);
    await this.#resources.close();
  }
  /** Untrusted programmatic entry point; HTTP decodes before calling execute. */
  dispatch(action: string, payload: unknown): Promise<ActionResult> {
    if (this.#closed) return Promise.reject(new Error("Session is closed"));
    const command = decodeWorkspaceCommand(action, payload);
    if (command) return this.execute(command);
    const candidateSecret =
      action === "model.configure" &&
      payload &&
      typeof payload === "object" &&
      "apiKey" in payload &&
      typeof payload.apiKey === "string"
        ? payload.apiKey
        : "";
    return Promise.resolve(
      this.rejected(
        new WorkspaceRejection("Invalid workspace command", "invalid_command"),
        candidateSecret,
      ),
    );
  }
  execute(command: WorkspaceCommand): Promise<ActionResult> {
    if (this.#closed) return Promise.reject(new Error("Session is closed"));
    return this.#track(this.#dispatch(command));
  }
  async #dispatch(command: WorkspaceCommand): Promise<ActionResult> {
    const { action, payload: data } = command;
    const candidateSecret = action === "model.configure" ? data.apiKey : "";
    try {
      if (action === "evaluation.start") {
        const selected = this.#requireConfiguredSelection(data.selectionId);
        const target = data.target;
        if (
          typeof target === "string" &&
          !/^https:\/\/github\.com\/(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d*\/?$/i.test(
            target,
          )
        )
          throw new WorkspaceRejection("Target must be a GitHub pull request URL or code snippet");
        if ([...this.#secrets].some((key) => containsSecret([target, data.request], key)))
          throw new WorkspaceRejection(
            "Credential disclosure refused",
            "credential_disclosure_refused",
          );
        const userText = data.userText ?? (typeof target === "string" ? target : target.text);
        this.#startReview(
          selected,
          {
            target,
            ...(data.request === undefined ? {} : { request: data.request }),
            includeSuggestions: data.includeSuggestions === true,
          },
          userText,
          this.#turnId(data.turnId),
        );
        return { ok: true, state: this.snapshot() };
      }
      if (action === "suggestions.start") {
        const selected = this.#requireConfiguredSelection(data.selectionId);
        const evaluation = this.#evaluation.report;
        if (!evaluation || !this.#evaluation.identity)
          throw new WorkspaceRejection("A usable evaluation is required for suggestions");
        if (data.evaluationIdentity !== this.#evaluation.identity)
          throw new WorkspaceRejection("Evaluation identity does not match the current report");
        this.#startReview(
          selected,
          { evaluation },
          data.userText ?? "生成修改建议",
          this.#turnId(data.turnId),
        );
        return { ok: true, state: this.snapshot() };
      }
      if (
        action === "review.cancel" ||
        action === "evaluation.cancel" ||
        action === "suggestions.cancel"
      ) {
        if (
          !this.#review ||
          this.#review.run.identity !== data.identity ||
          this.#review.controller.signal.aborted ||
          (action !== "review.cancel" && action !== `${this.#review.kind}.cancel`)
        )
          throw new WorkspaceRejection("No matching review to cancel");
        this.#cancelReview(this.#review.kind === "evaluation");
        return { ok: true, state: this.snapshot() };
      }
      switch (action) {
        case "workspace.discover": {
          let root = pathText(data.root);
          if (/^[A-Za-z]:[\\/]/.test(root)) {
            if (process.platform !== "linux" || !/microsoft/i.test(release()))
              throw new WorkspaceRejection("Windows paths require WSL and wslpath");
            try {
              const output = execFileSync("wslpath", ["-u", root], {
                timeout: 5000,
                maxBuffer: 65536,
              });
              // wslpath runs on Linux: strip its LF terminator, not path whitespace.
              root = new TextDecoder("utf-8", { fatal: true }).decode(output).replace(/\n$/, "");
              if (!root.startsWith("/")) throw new WorkspaceRejection("invalid path");
            } catch {
              throw new WorkspaceRejection("Windows path could not be converted by wslpath");
            }
          }
          const boundToWorkspace = this.#plan?.workspaceIdentity !== undefined;
          this.#invalidate(
            !boundToWorkspace && !this.#disclosure && !!this.#plan?.session.review()?.eligible,
          );
          if (boundToWorkspace) this.#plan = undefined;
          const generation = this.#generation;
          this.#sandboxAvailable = null;
          this.#resources.replaceWorkspace();
          if (!isAbsolute(root)) throw new WorkspaceRejection("Project root must be absolute");
          const review = await discoverWorkspace(root, data.exclusions).catch(() => {
            throw new WorkspaceRejection(
              "Workspace discovery failed: check the Git project root, index and exclusions",
            );
          });
          if (generation !== this.#generation) {
            await closeWorkspaceReview(review);
            throw new WorkspaceRejection("Workspace discovery was superseded");
          }
          const sandboxAvailable =
            process.platform === "linux" &&
            (await access("/usr/bin/bwrap").then(
              () => true,
              () => false,
            ));
          if (generation !== this.#generation) {
            await closeWorkspaceReview(review);
            throw new WorkspaceRejection("Workspace discovery was superseded");
          }
          this.#sandboxAvailable = sandboxAvailable;
          this.#resources.replaceWorkspace(review);
          this.#emit("workspace", "result", "completed");
          break;
        }
        case "model.offline": {
          const targetPath = pathText(data.targetPath);
          const { checkDescription } = data;
          const model = createOfflineModel({
            targetPath,
            replacement: data.replacement,
            checkDescription,
          });
          this.#invalidate();
          this.#model = {
            mode: "offline",
            recipient: "offline (local deterministic model)",
            model,
            offline: { targetPath, replacement: data.replacement },
          };
          this.#emit("model", "result", "completed");
          break;
        }
        case "model.configure": {
          const { endpoint, model } = data;
          this.#selectConfigured({
            endpoint,
            ...(data.apiKey ? { apiKey: data.apiKey } : {}),
            config: { model },
          });
          this.#emit("model", "result", "completed");
          break;
        }
        case "model.configured": {
          if (!this.#hostModel)
            throw new WorkspaceRejection("No configured model is available from the host");
          this.#selectConfigured(this.#hostModel);
          this.#emit("model", "result", "completed");
          break;
        }
        case "chat.preview": {
          const model = this.#requireModel();
          if (model.mode !== "configured")
            throw new WorkspaceRejection("Offline model does not support chat");
          const messages = chatMessages(data.messages);
          if ([...this.#secrets].some((key) => containsSecret(messages, key)))
            throw new WorkspaceRejection(
              "Credential disclosure refused",
              "credential_disclosure_refused",
            );
          if (messages.length !== 1 || messages[0]?.content !== CONNECTION_TEST_MESSAGE)
            throw new WorkspaceRejection(
              "Chat preview is only available for the fixed connection test",
            );
          this.#invalidateChat();
          this.#chatDisclosure = {
            identity: randomUUID(),
            recipient: model.recipient,
            mode: "configured",
            request: { messages, config: structuredClone(model.config) },
            requestId: null,
          };
          this.#chatModel = model;
          this.#emit("model", "proposed", "proposed", this.#chatDisclosure.identity);
          break;
        }
        case "chat.authorize": {
          const pending = this.#chatDisclosure;
          if (
            !pending ||
            pending.identity !== data.identity ||
            pending.requestId !== null ||
            this.#chatModel !== this.#model
          )
            throw new WorkspaceRejection("Disclosure preview does not match");
          pending.requestId = approvalRequestId(data);
          this.#emit("model", "authorization", "allowed", pending.identity);
          break;
        }
        case "chat.generate":
        case "chat.send": {
          const connectionTest = action === "chat.generate";
          let model: ConfiguredSelection;
          let messages: readonly ChatMessage[];
          let config: ModelGenerationConfig;
          let actionId: string;
          let requestId: string;
          if (connectionTest) {
            const pending = this.#chatDisclosure;
            const previewModel = this.#chatModel;
            if (
              !pending?.requestId ||
              pending.requestId !== data.requestId ||
              pending.identity !== data.identity ||
              !previewModel ||
              previewModel !== this.#model
            )
              throw new WorkspaceRejection("Explicit authorization of this disclosure is required");
            model = previewModel;
            ({ messages, config } = pending.request);
            actionId = pending.identity;
            requestId = pending.requestId;
          } else {
            const selected = this.#requireConfiguredSelection(data.selectionId);
            messages = chatMessages(data.messages);
            if (data.includeRetainedContext === true && messages.length !== 1)
              throw new WorkspaceRejection("Retained chat context requires a single user message");
            if ([...this.#secrets].some((key) => containsSecret(messages, key)))
              throw new WorkspaceRejection(
                "Credential disclosure refused",
                "credential_disclosure_refused",
              );
            model = selected;
            config = selected.config;
            actionId = this.#turnId(data.turnId);
            requestId = actionId;
          }
          this.#invalidateChat();
          const run = { identity: randomUUID(), requestId };
          const controller = new AbortController();
          this.#activeChat = { run, actionId, controller };
          this.#chatStatus = "running";
          const turn: ChatTurn | undefined = connectionTest
            ? undefined
            : {
                id: actionId,
                selectionId: model.selectionId,
                userText: messages[messages.length - 1]!.content,
                reply: null,
                status: "running",
                progress: newProgress(),
              };
          if (turn) {
            if (this.#chatTurns.length === 40) this.#chatTurns.shift();
            this.#chatTurns.push(turn);
            if (action === "chat.send" && data.includeRetainedContext === true) {
              const retained = this.#retainedMessages(model.selectionId);
              retained.push(messages[0]!);
              messages = retained;
            }
          }
          this.#emit("model", "started", "started", actionId);
          try {
            if (controller.signal.aborted) throw new WorkspaceRejection("Chat was superseded");
            if (turn) {
              turn.progress.modelRequests++;
              turn.progress.modelPending = true;
              turn.progress.operations.push({
                id: 1,
                kind: "model",
                label: `model.generate(${config.model})`,
                startedAt: Date.now(),
                status: "running",
              });
            }
            const response = await model.model.generate({
              runId: run.identity,
              stepIndex: 0,
              messages,
              tools: [],
              config,
              signal: controller.signal,
            });
            if (controller.signal.aborted) throw new WorkspaceRejection("Chat was superseded");
            if (response.kind !== "message")
              throw new WorkspaceRejection("Configured model request failed");
            if (turn) {
              turn.reply = this.#safeText(response.content);
              finishChatTurn(turn, "completed");
            }
            this.#chatStatus = "completed";
            this.#activeChat = undefined;
            this.#emit("model", "result", "completed", actionId);
          } catch (error) {
            if (controller.signal.aborted) throw new WorkspaceRejection("Chat was superseded");
            if (turn) {
              turn.reply = chatFailureMessage(error);
              if (
                isModelPortError(error) &&
                error.httpStatus !== undefined &&
                turn.progress.operations[0]
              )
                turn.progress.operations[0].httpStatus = error.httpStatus;
              finishChatTurn(turn, "failed");
            }
            this.#chatStatus = "failed";
            this.#activeChat = undefined;
            this.#emit("model", "result", "failed", actionId, "error");
            return {
              ok: false,
              error: {
                kind: "rejected",
                code: "rejected",
                message: this.#safeText(chatFailureMessage(error)),
              },
              state: this.snapshot(),
            };
          }
          break;
        }
        case "chat.dismissPreview": {
          const pending = this.#chatDisclosure;
          if (
            !pending ||
            pending.identity !== data.identity ||
            (data.requestId !== undefined && pending.requestId !== data.requestId)
          )
            throw new WorkspaceRejection("Disclosure preview does not match");
          this.#invalidateChat();
          this.#emit("model", "authorization", "denied", pending.identity);
          break;
        }
        case "chat.cancel": {
          if (!this.#activeChat || this.#activeChat.run.identity !== data.identity)
            throw new WorkspaceRejection("No matching chat to cancel");
          this.#invalidateChat();
          break;
        }
        case "planning.fromPullRequest": {
          const { id, text: instruction, url } = data;
          if (
            !/^https:\/\/github\.com\/(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d*\/?$/i.test(
              url,
            )
          )
            throw new WorkspaceRejection("Target must be a public GitHub pull request URL");
          if ([...this.#secrets].some((key) => containsSecret(data, key)))
            throw new WorkspaceRejection(
              "Credential disclosure refused",
              "credential_disclosure_refused",
            );
          const projectSource = this.#resources.selectedPathsForNewPlan(
            data.paths,
            data.workspaceIdentity,
          );
          const materials = data.materials ?? "";
          this.#invalidate();
          this.#plan = undefined;
          this.#evaluation = emptyEvaluation();
          this.#suggestions = emptyReview();
          const generation = this.#generation;
          const { run, controller } = this.#startPlanning(id);
          let readError: string | undefined;
          try {
            const access = this.#githubToken
              ? await this.#pullRequestRepositories(url, controller.signal)
              : undefined;
            if (generation !== this.#generation || controller.signal.aborted)
              throw new WorkspaceRejection("Pull request planning was superseded");
            if (access && !access.repositories) {
              readError = access.error;
            } else {
              const source = await collectCodeSources(
                { kind: "github", url },
                {
                  signal: controller.signal,
                  ...(access?.repositories && this.#githubToken
                    ? { github: { repositories: access.repositories, token: this.#githubToken } }
                    : {}),
                },
              );
              await source.verify();
              if (generation !== this.#generation || controller.signal.aborted)
                throw new WorkspaceRejection("Pull request planning was superseded");
              const snapshot = source.snapshot;
              if (
                !snapshot.consistent ||
                snapshot.issues.some(
                  (issue) => issue.fatal || issue.code === "verification_unavailable",
                )
              )
                throw new WorkspaceRejection("Pull request source could not be read and verified");
              if (!snapshot.items.some((item) => item.role === "target"))
                throw new WorkspaceRejection("Pull request has no readable changed code");
              const identity = identityOf(snapshot.schema, snapshot);
              if (!identity.ok)
                throw new WorkspaceRejection("Pull request source identity unavailable");
              const plan = new PlanningSession(id, {
                task: {
                  schema: "lorelum.judge.task-contract/v1",
                  id,
                  taskClass: "code",
                  text: instruction,
                },
                sources: [
                  {
                    id: "request",
                    kind: "user",
                    locator: "user",
                    version: "1",
                    content: instruction,
                    status: "available",
                  },
                  {
                    id: "pull-request",
                    kind: "reference",
                    locator: url,
                    version: identity.identity,
                    content: JSON.stringify(snapshot),
                    status:
                      snapshot.omitted.length ||
                      snapshot.items.some((item) => !item.complete) ||
                      snapshot.issues.length
                        ? "truncated"
                        : "available",
                  },
                  ...(materials
                    ? [
                        {
                          id: "material",
                          kind: "reference" as const,
                          locator: "local-user-material",
                          version: "1",
                          content: materials,
                          status: "available" as const,
                        },
                      ]
                    : []),
                  ...(projectSource ? [projectSource] : []),
                ],
              });
              this.#plan = { session: plan, workspaceIdentity: projectSource?.version };
            }
          } finally {
            if (this.#planning?.run === run) {
              this.#planning = undefined;
              if (this.#plan) this.#emit("planning", "result", "created", run.identity);
              else this.#emit("planning", "result", "failed", run.identity, "error");
            }
          }
          if (readError !== undefined)
            return {
              ok: false,
              error: { kind: "rejected", code: "rejected", message: this.#safeText(readError) },
              state: this.snapshot(),
            };
          break;
        }
        case "planning.fromEvaluation": {
          const { id, text: instruction } = data;
          if (/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/i.test(instruction))
            throw new WorkspaceRejection(
              "A pull request must be read as the planning source, not paired with a previous evaluation",
            );
          const report = this.#evaluation.report;
          if (!report || !this.#evaluation.identity)
            throw new WorkspaceRejection("A usable evaluation is required for planning");
          if (data.evaluationId !== report.id || data.sourceIdentity !== report.sourceIdentity)
            throw new WorkspaceRejection(
              "Evaluation identity does not match the current planning source",
            );
          const evaluationIdentity = this.#evaluation.identity;
          const advice = this.#suggestions.report;
          const linkedAdvice =
            advice &&
            ["completed", "partial"].includes(this.#suggestions.status) &&
            advice.evaluationIdentity === evaluationIdentity
              ? advice
              : null;
          const projectSource = this.#resources.selectedPathsForNewPlan(
            data.paths,
            data.workspaceIdentity,
          );
          const conversation = data.conversation ?? "";
          const materials = data.materials ?? "";
          const plan = new PlanningSession(id, {
            task: {
              schema: "lorelum.judge.task-contract/v1",
              id,
              taskClass: "code",
              text: instruction,
            },
            sources: [
              {
                id: "request",
                kind: "user",
                locator: "user",
                version: "1",
                content: instruction,
                status: "available",
              },
              {
                id: "evaluation",
                kind: "reference",
                locator: `evaluation:${report.id}`,
                version: report.sourceIdentity,
                content: JSON.stringify({
                  status: report.status,
                  request: report.request,
                  source: report.source,
                  result: report.result,
                  issues: report.issues,
                  limitations: report.limitations,
                }),
                status:
                  report.source.omitted.length > 0 ||
                  report.source.items.some((item) => !item.complete)
                    ? "truncated"
                    : "available",
              },
              ...(linkedAdvice
                ? [
                    {
                      id: "suggestions",
                      kind: "reference" as const,
                      locator: "evaluation-suggestions",
                      version: linkedAdvice.evaluationIdentity,
                      content: JSON.stringify({
                        status: linkedAdvice.status,
                        result: linkedAdvice.result,
                        gaps: linkedAdvice.gaps,
                        limitations: linkedAdvice.limitations,
                      }),
                      status: "available" as const,
                    },
                  ]
                : []),
              ...(materials
                ? [
                    {
                      id: "material",
                      kind: "reference" as const,
                      locator: "local-user-material",
                      version: "1",
                      content: materials,
                      status: "available" as const,
                    },
                  ]
                : []),
              ...(projectSource ? [projectSource] : []),
              ...(conversation
                ? [
                    {
                      id: "conversation",
                      kind: "reference" as const,
                      locator: "visible-conversation",
                      version: "1",
                      content: conversation,
                      status: "available" as const,
                    },
                  ]
                : []),
            ],
          });
          this.#invalidate();
          this.#plan = { session: plan, workspaceIdentity: projectSource?.version };
          this.#emit("planning", "result", "created");
          break;
        }
        case "planning.create": {
          const { id, inputs } = data;
          if (inputs.sources.some((source) => source.locator === "selected-workspace"))
            throw new WorkspaceRejection("Invalid selected project paths");
          const projectSource = this.#resources.selectedPathsForNewPlan(
            data.paths,
            data.workspaceIdentity,
          );
          const plan = new PlanningSession(
            id,
            projectSource ? { ...inputs, sources: [...inputs.sources, projectSource] } : inputs,
          );
          this.#invalidate();
          this.#plan = { session: plan, workspaceIdentity: projectSource?.version };
          this.#emit("planning", "result", "created");
          break;
        }
        case "planning.preview": {
          const plan = this.#requirePlan();
          const current = plan.review();
          if (
            (current?.identity ?? plan.sessionIdentity) !== data.identity ||
            current?.revision !== data.revision
          )
            throw new WorkspaceRejection("Plan identity or revision does not match");
          const model = this.#requireModel();
          const instructions = data.instructions ?? "";
          let resolution: WorkflowDecision | undefined;
          if (data.resolution !== undefined) {
            const { planId, revision, planIdentity, conflictIds } = data.resolution;
            const decision = validateWorkflowDecision({
              schema: "workflow-decision/v1",
              action: "resolve",
              planId,
              revision,
              planIdentity,
              conflictIds,
              hostDecisionRef: `local:resolve:${randomUUID()}`,
            });
            if (!decision.ok) throw new WorkspaceRejection("Invalid conflict resolution");
            resolution = decision.value;
          }
          const preview = plan.previewModelDisclosure(
            model.model,
            instructions,
            model.config,
            resolution,
          );
          const messages = planningModelMessages(preview.request);
          if (
            [...this.#secrets].some(
              (key) => containsSecret(preview.request, key) || containsSecret(messages, key),
            )
          )
            throw new WorkspaceRejection(
              "Credential disclosure refused",
              "credential_disclosure_refused",
            );
          this.#disclosure = {
            ...preview,
            request: { ...preview.request, messages },
            instructions,
            ...(resolution ? { resolution } : {}),
            recipient: model.recipient,
            mode: model.mode,
            requestId: null,
          };
          this.#emit("disclosure", "proposed", "proposed");
          break;
        }
        case "planning.dismissPreview": {
          const pending = this.#disclosure;
          if (
            !pending ||
            pending.identity !== data.identity ||
            (data.requestId !== undefined && pending.requestId !== data.requestId)
          )
            throw new WorkspaceRejection("Disclosure preview does not match");
          this.#disclosure = undefined;
          this.#emit("disclosure", "authorization", "denied");
          break;
        }
        case "planning.authorize": {
          const pending = this.#disclosure;
          const model = this.#requireModel();
          if (!pending || pending.identity !== data.identity || pending.requestId !== null)
            throw new WorkspaceRejection("Disclosure preview does not match");
          const requestId = approvalRequestId(data);
          this.#unwrap(this.#requirePlan().authorizeModelDisclosure(model.model, pending.identity));
          pending.requestId = requestId;
          this.#emit("disclosure", "authorization", "allowed");
          break;
        }
        case "planning.generate": {
          const pending = this.#disclosure;
          const model = this.#requireModel();
          if (
            !pending?.requestId ||
            pending.requestId !== data.requestId ||
            pending.identity !== data.identity
          )
            throw new WorkspaceRejection("Explicit authorization of this disclosure is required");
          this.#invalidateChat();
          this.#resources.revokeProposalRetainingUnusedSource();
          this.#stopPlanning();
          const plan = this.#requirePlan();
          ++this.#generation;
          this.#disclosure = undefined;
          const { run, controller } = this.#startPlanning(pending.requestId);
          try {
            const result = await plan.generate({
              model: model.model,
              runId: run.identity,
              signal: controller.signal,
              disclosureIdentity: pending.identity,
              instructions: pending.instructions,
              ...(pending.resolution ? { resolution: pending.resolution } : {}),
              ...(model.config ? { config: model.config } : {}),
            });
            if (this.#planning?.run !== run)
              throw new WorkspaceRejection("Planning was superseded");
            if (!result.ok && result.error.kind === "response")
              throw new WorkspaceRejection(
                "Model returned an invalid plan proposal. Preview and authorize a new request to retry.",
              );
            this.#unwrap(result);
          } catch (error) {
            if (this.#planning?.run === run) {
              this.#planning = undefined;
              this.#emit("planning", "result", "failed", run.identity, "error");
            }
            throw error;
          }
          this.#planning = undefined;
          this.#invalidateChat();
          this.#emit("planning", "result", "completed", run.identity);
          break;
        }
        case "planning.stop": {
          if (!this.#planning)
            throw new WorkspaceRejection("No planning operation is running", "no_active_planning");
          if (this.#planning.run.identity !== data.identity)
            throw new WorkspaceRejection("No matching planning run to stop");
          this.#plan?.session.revokeModelDisclosure();
          this.#stopPlanning();
          break;
        }
        case "planning.confirm": {
          this.#unwrap(
            this.#requirePlan().confirm(
              data.identity,
              data.revision,
              `local:confirm:${randomUUID()}`,
            ),
          );
          this.#invalidateChat();
          this.#disclosure = undefined;
          this.#emit("planning", "authorization", "allowed");
          break;
        }
        case "planning.reject": {
          const plan = this.#requirePlan();
          const review = plan.review();
          if (!review || review.identity !== data.identity || review.revision !== data.revision)
            throw new WorkspaceRejection("Plan identity or revision does not match");
          this.#resources.revokeProposalRetainingUnusedSource();
          const decisionRef = `local:reject:${randomUUID()}`;
          this.#unwrap(
            review.status === "confirmed" ? plan.revoke(decisionRef) : plan.invalidate(decisionRef),
          );
          this.#stopPlanning();
          this.#invalidateChat();
          this.#disclosure = undefined;
          this.#emit("planning", "authorization", "denied");
          break;
        }
        case "planning.revokeDisclosure": {
          this.#invalidate();
          this.#emit("disclosure", "authorization", "denied");
          break;
        }
        case "execution.propose": {
          const plan = this.#requirePlan();
          const model = this.#requireModel();
          if (!this.#resources.workspace)
            throw new WorkspaceRejection("Discover a workspace first");
          if (!this.#sandboxAvailable)
            throw new WorkspaceRejection("Linux bubblewrap is unavailable");
          if (this.#resources.running || this.#planning)
            throw new WorkspaceRejection("Another background operation is running");
          this.#resources.revokeProposalRetainingUnusedSource();
          let { permission } = data;
          const permissionKeys = [
            "planIdentity",
            "planRevision",
            "workspaceIdentity",
            "readPaths",
            "commandReadPaths",
            "writePaths",
            "writablePaths",
            "commands",
            "disclosures",
            "modelRecipient",
            "limits",
            "expiresAt",
            "isolation",
            "verificationIdentity",
          ];
          if (Object.keys(permission).some((key) => !permissionKeys.includes(key)))
            throw new WorkspaceRejection("Unsupported permission or resource limit");
          if (permission.modelRecipient !== model.recipient)
            throw new WorkspaceRejection("Model recipient does not match selected model");
          let verification: VerificationConfiguration;
          {
            const v = data.verification;
            if (model.offline) {
              if (v.review !== undefined)
                throw new WorkspaceRejection("Offline review uses only the fixed local checker");
              const offline = model.offline;
              if (
                permission.readPaths.length !== 1 ||
                permission.readPaths[0] !== offline.targetPath ||
                !permission.disclosures.includes("file-content")
              )
                throw new WorkspaceRejection(
                  "Offline review requires file-content disclosure for exactly the selected file",
                );
              if (v.checks.length !== 1)
                throw new WorkspaceRejection(
                  "Offline review requires exactly one independent check",
                );
              const checkId = v.checks[0]!.id;
              const fileEvidenceId = workflowCandidateEvidenceId(offline.targetPath);
              const checkEvidenceId = workflowCheckEvidenceId(checkId);
              const definition = {
                schema: "lorelum.judge.measurement-definition/v2",
                id: "offline-replacement-review",
                criteria: [
                  {
                    schema: "lorelum.judge.criterion/v1",
                    id: "offline-result",
                    kind: "contract",
                    description:
                      "Selected file exactly matches the supplied replacement and the independent check passes",
                    mandatory: true,
                    source: { origin: "contract", ref: "offline-replacement" },
                    anchors: [
                      { verdict: "met", description: "Both observations are satisfied" },
                      { verdict: "unmet", description: "An observation is not satisfied" },
                    ],
                    evidence: [
                      { evidenceId: fileEvidenceId, role: "primary" },
                      { evidenceId: checkEvidenceId, role: "primary" },
                    ],
                  },
                ],
                metadata: [
                  {
                    criterionId: "offline-result",
                    role: "decisive",
                    covers: [],
                    appliesTo: [plan.review()?.plan.task.taskClass ?? "code"],
                  },
                ],
              };
              const checker: ProgramChecker = ({ evidence, signal }) => {
                signal.throwIfAborted();
                const view = workflowEvidenceView(evidence);
                const candidate = view.candidate(offline.targetPath);
                const check = view.check(checkId);
                const verdict =
                  !candidate || !check || candidate.candidateIdentity !== check.candidateIdentity
                    ? "insufficient"
                    : candidate.content === offline.replacement && check.result.status === "passed"
                      ? "met"
                      : "unmet";
                return {
                  verdicts: [
                    {
                      schema: "lorelum.judge.verdict/v1",
                      criterionId: "offline-result",
                      verdict,
                      evidenceIds:
                        verdict === "insufficient" ? [] : [fileEvidenceId, checkEvidenceId],
                    },
                  ],
                };
              };
              verification = {
                checks: v.checks,
                review: {
                  input: {
                    definition,
                    method: {
                      kind: "program",
                      checker: { id: "local-offline-replacement", version: "1" },
                    },
                  },
                  ports: { checker },
                },
              };
            } else {
              const config = model.config;
              if (!config || !this.#hostModel)
                throw new WorkspaceRejection("Configured model is unavailable");
              const { model: modelName, ...decoding } = config;
              const method = {
                kind: "llm" as const,
                provider: {
                  protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
                  adapterVersion: PROVIDER_ADAPTER_VERSION,
                },
                endpointIdentity: describeEndpoint(this.#hostModel.endpoint).identity,
                model: { provider: PROVIDER_LABEL, name: modelName },
                ...(Object.keys(decoding).length ? { decoding } : {}),
              };
              const planned = plan.review()?.plan;
              if (!planned || v.checks.length === 0)
                throw new WorkspaceRejection("At least one approved check is required");
              const criteria = v.checks.map(({ id }, index) => {
                return {
                  schema: "lorelum.judge.criterion/v1",
                  id: `check-criterion-${index + 1}`,
                  kind: "contract",
                  description: `Independent check ${id} passes`,
                  mandatory: true,
                  source: { origin: "contract", ref: id },
                  anchors: [
                    { verdict: "met", description: "The independent check passed" },
                    { verdict: "unmet", description: "The independent check failed" },
                  ],
                  evidence: [{ evidenceId: workflowCheckEvidenceId(id), role: "primary" }],
                };
              });
              const definition = {
                schema: "lorelum.judge.measurement-definition/v2",
                id: "approved-checks-review",
                criteria,
                metadata: criteria.map((criterion) => ({
                  criterionId: criterion.id,
                  role: "decisive",
                  covers: [],
                  appliesTo: [planned.task.taskClass],
                })),
              };
              const review = v.review;
              const input = review?.input ?? {};
              if (input.method !== undefined) {
                const requested = identityOf("local-review-method/v1", input.method);
                const actual = identityOf("local-review-method/v1", method);
                if (!requested.ok || !actual.ok || requested.identity !== actual.identity)
                  throw new WorkspaceRejection("Review method differs from the host model");
              }
              verification = {
                checks: v.checks,
                review: {
                  input: {
                    ...input,
                    definition: input.definition ?? definition,
                    method,
                  },
                  ports: { model: model.model },
                  ...(review?.gate === undefined ? {} : { gate: review.gate }),
                },
              };
            }
            const identity = verificationIdentity(verification);
            if (
              permission.verificationIdentity !== undefined &&
              permission.verificationIdentity !== identity
            )
              throw new WorkspaceRejection("Verification identity does not match configuration");
            permission = { ...permission, verificationIdentity: identity };
          }
          this.#resources.propose(plan, permission, verification);
          this.#emit("execution", "proposed", "proposed");
          break;
        }
        case "execution.authorize": {
          this.#resources.authorize(data.identity, this.#requireModel().model, data.decisionRef);
          this.#emit("execution", "authorization", "allowed");
          break;
        }
        case "execution.run": {
          if (this.#review?.controller.signal.aborted === false)
            throw new WorkspaceRejection("Another background operation is running");
          const run = this.#resources.start(data.identity);
          const permission = run.receipt.proposal.permission;
          const { controller } = run;
          const model = this.#requireModel();
          this.#emit("execution", "started", "started");
          const runId = randomUUID();
          let terminalReason: WorkflowSessionEvent["reason"] = null;
          let terminalStatus: string | undefined;
          let observedReviewStatus: ExecutionReviewStatus = "unavailable";
          try {
            const result = await run.source.session.implement({
              model: model.model,
              sandbox: createBubblewrapSandbox(),
              runId,
              signal: controller.signal,
              ...(model.mode === "configured"
                ? {
                    authorizeModelCall: (id: string, request: ModelRequest) => {
                      refuseCredentialDisclosure(request, this.#secrets);
                      return this.#resources.requestDisclosure(
                        run,
                        {
                          identity: this.#actionId("model", `${runId}:${id}`),
                          recipient: model.recipient,
                          request: {
                            messages: request.messages,
                            config: request.config ?? model.config,
                          },
                        },
                        request.signal,
                      );
                    },
                  }
                : {}),
              onEvent: (event) => {
                if (event.kind === "terminal") {
                  terminalReason = event.reason ?? null;
                  terminalStatus = event.status;
                  return;
                }
                if (
                  event.kind === "review" &&
                  event.stage === "result" &&
                  (event.status === "completed" ||
                    event.status === "failed" ||
                    event.status === "cancelled")
                )
                  observedReviewStatus = event.status;
                const details: { path?: string; commandIndex?: number } = {};
                if (
                  event.path &&
                  ((event.kind === "read" && permission.readPaths.includes(event.path)) ||
                    (event.kind === "write" && permission.writePaths.includes(event.path)))
                )
                  details.path = event.path;
                if (
                  event.kind === "command" &&
                  event.commandIndex !== undefined &&
                  Number.isSafeInteger(event.commandIndex) &&
                  event.commandIndex >= 0 &&
                  event.commandIndex < permission.commands.length
                )
                  details.commandIndex = event.commandIndex;
                this.#emit(
                  event.kind,
                  event.stage,
                  event.status,
                  `${runId}:${event.id}`,
                  event.reason ?? null,
                  details,
                );
              },
            });
            this.#resources.finish(run, result, () =>
              this.#projectResult(runId, result, permission, terminalReason, observedReviewStatus),
            );
            if (terminalStatus)
              this.#emit("terminal", "terminal", terminalStatus, undefined, terminalReason);
          } catch (error) {
            this.#resources.fail(run, runId);
            this.#emit(
              "terminal",
              "terminal",
              controller.signal.aborted ? "cancelled" : "failed",
              undefined,
              controller.signal.aborted ? "revoked" : "error",
            );
            throw error;
          }
          break;
        }
        case "execution.disclosure.allow":
        case "execution.disclosure.deny": {
          this.#resources.decideDisclosure(data.identity, action === "execution.disclosure.allow");
          break;
        }
        case "execution.cancel": {
          const status = this.#resources.cancel(data.identity);
          this.#emit("execution", "authorization", "denied");
          if (status === "cancelled")
            this.#emit("terminal", "terminal", "cancelled", undefined, "revoked");
          break;
        }
        case "report.reveal": {
          this.#resources.reveal(data.identity, data.allowFullCandidateDiff === true);
          this.#emit("disclosure", "authorization", "allowed");
          break;
        }
        default:
          action satisfies never;
      }
      const cleanup = this.#resources.pendingCleanup();
      if (cleanup) await cleanup;
      return { ok: true, state: this.snapshot() };
    } catch (error) {
      return this.rejected(error, candidateSecret);
    }
  }
  rejected(error: unknown, candidateSecret = ""): ActionResult {
    const secrets = candidateSecret ? new Set(this.#secrets).add(candidateSecret) : this.#secrets;
    if (candidateSecret.trim()) secrets.add(candidateSecret.trim());
    const known = error instanceof WorkspaceRejection;
    return {
      ok: false,
      error: {
        kind: "rejected",
        code: known ? error.code : "unavailable",
        message: secretMask(secrets)(
          known
            ? error.message
            : "Action rejected: invalid input, unavailable prerequisite, or authorization mismatch",
        ),
      },
      state: this.#snapshot(secrets),
    };
  }
}
