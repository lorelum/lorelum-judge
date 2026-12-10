import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { release } from "node:os";
import {
  collectCodeSources,
  type EvaluateCodeResult,
  evaluateCode,
  type GenerateCodeSuggestionsResult,
  generateCodeSuggestions,
  type ProgramChecker,
} from "@lorelum/judge";
import type { CodeEvaluationReport, CodeSuggestionReport } from "@lorelum/judge-protocol";
import {
  codeEvaluationReportIdentity,
  type Identity,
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
  ControlledExecutionSession,
  closeWorkspaceReview,
  discoverWorkspace,
  type ExecutionPermission,
  type ExecutionProposal,
  type ImplementationResult,
  type PlanningInputs,
  PlanningSession,
  planningModelMessages,
  type VerificationConfiguration,
  verificationIdentity,
  type WorkspaceCandidateReview,
  type WorkspaceExclusion,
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
import { createConfiguredModel, createOfflineModel } from "./model.js";
import type { TaskRun } from "./task-stop.js";

type HostModel = {
  readonly endpoint: string;
  readonly apiKey?: string;
  readonly config: ModelGenerationConfig;
};
type PendingDisclosure = {
  readonly identity: Identity;
  readonly instructions: string;
  readonly resolution?: WorkflowDecision;
  readonly request: unknown;
  readonly recipient: string;
  readonly mode: string;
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
type ChatMessage = { readonly role: "user" | "assistant"; readonly content: string };
const CONNECTION_TEST_MESSAGE = "连接检查：请回复“连接成功”。";
const MAX_ACTION_HISTORY = 200;
const MAX_PREVIOUS_RESULTS = 8;
const MAX_CANDIDATE_AGE_MS = 60 * 60 * 1000;

function chatMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error("Chat messages must be a nonempty array");
  const messages: ChatMessage[] = value.map((entry: unknown) => {
    const message = object(entry);
    if (
      (message.role !== "user" && message.role !== "assistant") ||
      typeof message.content !== "string" ||
      !message.content.trim() ||
      Object.keys(message).some((key) => key !== "role" && key !== "content")
    )
      throw new Error("Invalid chat message");
    return { role: message.role, content: message.content };
  });
  if (messages.at(-1)?.role !== "user") throw new Error("Chat must end with a user message");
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

type ChatDisclosure = {
  readonly identity: string;
  readonly recipient: string;
  readonly mode: "configured";
  readonly request: {
    readonly messages: readonly ChatMessage[];
    readonly config: ModelGenerationConfig;
  };
  requestId: string | null;
};
type ExecutionDisclosure = {
  readonly identity: string;
  readonly recipient: string;
  readonly request: { readonly messages: unknown; readonly config: ModelGenerationConfig };
  readonly decide: (allowed: boolean) => void;
  readonly expiresAt: number;
};
type ReviewState = {
  status: "idle" | "running" | "completed" | "partial" | "failed" | "cancelled";
  report: unknown | null;
  text: string | null;
  issues: unknown | null;
};
const emptyReview = (): ReviewState => ({ status: "idle", report: null, text: null, issues: null });
const emptyEvaluation = () => ({ ...emptyReview(), identity: null as Identity | null });
type ReviewOperation = {
  id: number;
  kind: "github" | "model";
  label: string;
  startedAt: number;
  durationMs?: number;
  status: "running" | "completed" | "failed" | "cancelled";
  httpStatus?: number;
};
type ReviewProgress = {
  startedAt: number;
  githubRequests: number;
  githubPending: number;
  modelRequests: number;
  modelPending: boolean;
  operations: ReviewOperation[];
  endedAt?: number;
};
type ReviewTurn = {
  id: string;
  userText: string;
  kind: "evaluation" | "suggestions";
  progress: ReviewProgress;
  evaluation: ReviewState | null;
  suggestions: ReviewState | null;
};
type ChatTurn = {
  id: string;
  selectionId: string;
  userText: string;
  reply: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  progress: ReviewProgress;
};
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

function skippedSuggestions(cancelled: boolean): ReviewState {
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
    throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${name} must be a nonempty string`);
  return value;
}
function pathText(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new Error("A nonempty path is required");
  if (!value.isWellFormed() || value.includes("\0")) throw new Error("Invalid path encoding");
  if (/[\r\n]/.test(value)) throw new Error("Project paths must not contain CR or LF");
  return value;
}
function approvalRequestId(data: Record<string, unknown>): string {
  const { requestId } = data;
  if (
    typeof requestId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) ||
    requestId === data.identity
  )
    throw new Error("Invalid approval request ID");
  return requestId;
}

function disclosureSnapshot(pending: PendingDisclosure | ChatDisclosure | undefined) {
  if (!pending) return null;
  const { requestId, ...preview } = pending;
  return { ...preview, authorized: requestId !== null };
}

const PROTOCOL_FIELDS = [
  "model",
  "sessionId",
  "sequence",
  "workspace",
  "diagnostics",
  "plan",
  "disclosure",
  "chat",
  "chatDisclosure",
  "execution",
  "executionDisclosure",
  "evaluation",
  "suggestions",
  "reviewProgress",
  "reviewTurns",
  "chatTurns",
  "userText",
  "progress",
  "reply",
  "conflictIds",
  "resolution",
  "hostDecisionRef",
  "planningRunning",
  "activeRuns",
  "planning",
  "requestId",
  "operations",
  "endedAt",
  "httpStatus",
  "label",
  "startedAt",
  "githubRequests",
  "githubPending",
  "modelRequests",
  "modelPending",
  "issues",
  "status",
  "recipient",
  "selectionId",
  "config",
  "identity",
  "request",
  "messages",
  "role",
  "content",
  "authorized",
  "result",
  "proposal",
  "error",
  "path",
  "origin",
  "exclusionReason",
  "mode",
  "size",
  "revision",
  "eligible",
  "acceptanceProposed",
  "goal",
  "scope",
  "task",
  "acceptance",
  "id",
  "text",
  "source",
  "ref",
  "steps",
  "description",
  "acceptanceIds",
  "checks",
  "spec",
  "nonGoals",
  "missing",
  "conflicts",
  "sourceIds",
  "root",
  "gitIdentity",
  "candidates",
  "temperature",
  "topP",
  "maxTokens",
  "seed",
  "permission",
  "verification",
  "reason",
  "workspaceRoot",
  "evidence",
  "candidateIdentity",
  "review",
  "reviewStatus",
  "stopReason",
  "completeness",
  "report",
  "diff",
  "diffUnavailable",
  "quality",
  "diffAvailable",
  "diffRevealed",
  "actions",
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
  "executable",
  "args",
  "cwd",
  "totalTimeMs",
  "commandTimeMs",
  "modelCalls",
  "outputBytes",
];
function checkedBearerKey(raw: string): string {
  const key = raw.trim();
  // Canonicalize only HTTP padding. Never let Headers silently strip control
  // characters or encode a different credential from the one being protected.
  if (/[^\t -~]/.test(raw) || !/^[!-~]+$/.test(key)) throw new Error("Invalid bearer credential");
  if (PROTOCOL_FIELDS.some((field) => field.includes(key)) || "[redacted]".includes(key))
    throw new Error("API key conflicts with the session protocol");
  return key;
}
function secretForms(secret: string, limit: number): string[] {
  const forms = [secret];
  let previous = secret;
  while (previous.length <= limit) {
    const encoded = JSON.stringify(previous).slice(1, -1);
    if (encoded === previous || encoded.length > limit) break;
    forms.push(encoded);
    previous = encoded;
  }
  return forms.reverse();
}
function decodesToSecret(value: string, secret: string): boolean {
  for (;;) {
    if (value.includes(secret)) return true;
    const decoded = value
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .replace(/\\\\/g, "\\");
    if (decoded === value) return false;
    value = decoded;
  }
}
function maskSecret(value: string, secret: string): string {
  for (const form of secretForms(secret, value.length))
    value = value.split(form).join("[redacted]");
  if (decodesToSecret(value, secret)) return "[redacted]";
  return value;
}
function containsSecret(value: unknown, secret: string): boolean {
  if (typeof value === "string")
    return (
      secretForms(secret, value.length).some((form) => value.includes(form)) ||
      decodesToSecret(value, secret)
    );
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, secret));
  if (value && typeof value === "object")
    return Object.values(value).some((item) => containsSecret(item, secret));
  return false;
}
function containsSecretKey(value: unknown, secret: string): boolean {
  if (Array.isArray(value)) return value.some((item) => containsSecretKey(item, secret));
  if (value && typeof value === "object")
    return Object.entries(value).some(
      ([key, item]) => containsSecret(key, secret) || containsSecretKey(item, secret),
    );
  return false;
}
function redact(value: unknown, secret: string): unknown {
  if (!secret) return value;
  if (typeof value === "string") return maskSecret(value, secret);
  if (Array.isArray(value)) return value.map((item) => redact(item, secret));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        PROTOCOL_FIELDS.includes(key) ? key : maskSecret(key, secret),
        redact(item, secret),
      ]),
    );
  return value;
}
function json(value: unknown): void {
  const visit = (item: unknown): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry);
      return;
    }
    if (typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      for (const entry of Object.values(item as Record<string, unknown>)) visit(entry);
      return;
    }
    throw new Error("Only JSON values are accepted");
  };
  visit(value);
}

/** In-memory composition root. JSON proposals never become capabilities without a separate decision. */
export class SessionRouter {
  readonly #id = randomUUID();
  #hostModel: HostModel | undefined;
  readonly #secrets = new Set<string>();
  readonly #listeners = new Set<(event: unknown) => void>();
  #sequence = 0;
  #generation = 0;
  readonly #reviewTurns: ReviewTurn[] = [];
  readonly #chatTurns: ChatTurn[] = [];
  #workspace: WorkspaceCandidateReview | undefined;
  #sandboxAvailable: boolean | null = null;
  #model: ModelSelection | undefined;
  #plan: { session: PlanningSession; workspaceIdentity: string | undefined } | undefined;
  #disclosure: PendingDisclosure | undefined;
  #chatDisclosure: ChatDisclosure | undefined;
  #executionDisclosure: ExecutionDisclosure | undefined;
  #evaluation = emptyEvaluation();
  #suggestions: ReviewState = emptyReview();
  #review: ActiveReview | undefined;
  #chatModel: ConfiguredSelection | undefined;
  #chatStatus: "idle" | "running" | "completed" | "failed" = "idle";
  #activeChat: { run: TaskRun; actionId: string; controller: AbortController } | undefined;
  #execution: ControlledExecutionSession | undefined;
  #proposal: (ExecutionProposal & { transactionId: string }) | undefined;
  #executionStatus:
    | "idle"
    | "proposed"
    | "authorized"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "timed_out" = "idle";
  #result: unknown = null;
  #controller: AbortController | undefined;
  #planningRun: TaskRun | undefined;
  #verification: unknown = null;
  #checker: ProgramChecker | undefined;
  #rejectedLifecycleEvents = 0;
  readonly #actions = new Map<
    string,
    { event: WorkflowSessionEvent; path?: string; commandIndex?: number }
  >();
  readonly #previousResults: unknown[] = [];
  readonly #pendingWork = new Set<Promise<unknown>>();
  #candidate: { root: string; remove: () => Promise<void>; timer: NodeJS.Timeout } | undefined;
  readonly #candidateCleanups = new Set<Promise<void>>();
  #candidateCleanupError: unknown;
  #closed = false;
  #pendingDiff: string | null = null;
  #diffRevealed = false;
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
    for (const secret of this.#secrets) value = maskSecret(value, secret);
    return value;
  }
  #safe(value: unknown): unknown {
    if (typeof value === "string") return this.#safeText(value);
    if (Array.isArray(value)) return value.map((item) => this.#safe(item));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          for (const secret of this.#secrets) key = maskSecret(key, secret);
          return [key, this.#safe(item)];
        }),
      );
    return value;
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
  subscribe(listener: (event: unknown) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  snapshot(): unknown {
    return this.#safe({
      sessionId: this.#id,
      sequence: this.#sequence,
      workspace: this.#workspace ?? null,
      diagnostics: {
        rejectedLifecycleEvents: this.#rejectedLifecycleEvents,
        platform: process.platform,
        secureDiscovery: this.#workspace ? "passed" : "not_checked",
        bubblewrap:
          this.#sandboxAvailable === null
            ? "not_checked"
            : this.#sandboxAvailable
              ? "present"
              : "unavailable",
        isolation: "not_checked_until_execution",
      },
      model: this.#model
        ? {
            ...(this.#model.mode === "configured" ? { selectionId: this.#model.selectionId } : {}),
            mode: this.#model.mode,
            recipient: this.#model.recipient,
            config: this.#model.config ?? null,
          }
        : null,
      planningSessionIdentity: this.#plan?.session.sessionIdentity ?? null,
      plan: this.#plan?.session.review() ?? null,
      planningRunning: !!this.#planningRun,
      activeRuns: {
        chat: this.#activeChat?.run ?? null,
        review: this.#review?.run ?? null,
        planning: this.#planningRun ?? null,
      },
      disclosure: disclosureSnapshot(this.#disclosure),
      chatDisclosure: disclosureSnapshot(this.#chatDisclosure),
      executionDisclosure: this.#executionDisclosure
        ? {
            identity: this.#executionDisclosure.identity,
            recipient: this.#executionDisclosure.recipient,
            request: this.#executionDisclosure.request,
          }
        : null,
      chat: {
        messages:
          this.#model?.mode === "configured" ? this.#retainedMessages(this.#model.selectionId) : [],
        status: this.#chatStatus,
      },
      evaluation: this.#evaluation,
      suggestions: this.#suggestions,
      reviewProgress: this.#reviewTurns.at(-1)?.progress ?? null,
      reviewTurns: this.#reviewTurns,
      chatTurns: this.#chatTurns,
      execution: {
        status: this.#executionStatus,
        proposal: this.#proposal
          ? { identity: this.#proposal.transactionId, permission: this.#proposal.permission }
          : null,
        verification: this.#verification,
        result: this.#result
          ? { ...object(this.#result), workspaceRoot: this.#candidate?.root ?? null }
          : null,
        diffAvailable: this.#pendingDiff !== null,
        diffRevealed: this.#diffRevealed,
        previousResults: this.#previousResults,
        actions: [...this.#actions.values()],
      },
    });
  }
  #archiveResult(result: unknown): void {
    if (this.#previousResults.length === MAX_PREVIOUS_RESULTS) this.#previousResults.shift();
    this.#previousResults.push(result);
  }
  #removeCopy(remove: () => Promise<void>): void {
    // Only the workflow's inode-bound disposer can remove a stopped private tree.
    const cleanup = remove().catch((error: unknown) => {
      this.#candidateCleanupError ??= error;
    });
    this.#candidateCleanups.add(cleanup);
    void cleanup.then(() => this.#candidateCleanups.delete(cleanup));
  }
  #releaseCandidate(): void {
    if (!this.#candidate) return;
    const { remove, timer } = this.#candidate;
    this.#candidate = undefined;
    clearTimeout(timer);
    this.#removeCopy(remove);
  }
  #clearExecution(reuseSource = false): void {
    const cancelledPlanning = this.#planningRun;
    this.#executionDisclosure?.decide(false);
    this.#controller?.abort();
    if (this.#execution) {
      this.#execution.revoke();
      if (!reuseSource || this.#executionStatus === "running") {
        // Construction transferred the pinned reader. Only its owning session may close it.
        void this.#track(this.#execution.close());
        this.#execution = undefined;
        this.#workspace = undefined;
      }
    }
    this.#releaseCandidate();
    if (this.#result !== null) this.#archiveResult(this.#result);
    this.#proposal = undefined;
    this.#pendingDiff = null;
    this.#diffRevealed = false;
    this.#verification = null;
    this.#checker = undefined;
    this.#controller = undefined;
    this.#planningRun = undefined;
    this.#executionStatus = "idle";
    this.#result = null;
    if (cancelledPlanning)
      this.#emit("planning", "result", "cancelled", cancelledPlanning.identity);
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
    this.#controller?.abort();
    this.#clearExecution();
    this.#disclosure = undefined;
    if (!preserveReviewedPlan) this.#plan?.session.revokeModelDisclosure();
  }
  #selectedPathsSource(value: unknown, expectedWorkspace: unknown) {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((path) => typeof path !== "string"))
      throw new Error("Invalid selected project paths");
    const workspace = this.#workspace;
    if (!value.length) return undefined;
    if (
      !workspace ||
      expectedWorkspace !== workspace.identity ||
      value.some(
        (path) =>
          !workspace.candidates.some(
            (item) => item.path === path && item.status === "present" && !item.exclusionReason,
          ),
      )
    )
      throw new Error("Invalid selected project paths");
    return {
      id: "project-paths",
      kind: "reference" as const,
      locator: "selected-workspace",
      version: workspace.identity,
      content: JSON.stringify({
        paths: workspace.candidates
          .filter((item) => value.includes(item.path))
          .map((item) => ({ path: item.path, contentIdentity: item.contentIdentity })),
      }),
      status: "available" as const,
    };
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
        throw new Error("Model recipient or configuration cannot be safely displayed");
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
      throw new Error("Model recipient or configuration cannot be safely displayed");
    const model: ModelPort = {
      generate: async (request) => {
        request.signal.throwIfAborted();
        if ([...this.#secrets].some((key) => containsSecret(request.messages, key)))
          throw new Error("Credential disclosure refused");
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
  #previewExecutionCall(
    identity: string,
    model: ConfiguredSelection,
    request: ModelRequest,
    expiresAt: number,
  ): Promise<boolean> {
    if ([...this.#secrets].some((key) => containsSecret(request.messages, key)))
      throw new Error("Credential disclosure refused");
    request.signal.throwIfAborted();
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const decide = (allowed: boolean) => {
      request.signal.removeEventListener("abort", abort);
      this.#executionDisclosure = undefined;
      resolve(allowed);
    };
    const abort = () => decide(false);
    this.#executionDisclosure = {
      identity,
      recipient: model.recipient,
      request: { messages: request.messages, config: request.config ?? model.config },
      expiresAt,
      decide,
    };
    request.signal.addEventListener("abort", abort, { once: true });
    return promise;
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
    if (this.#review || this.#executionStatus === "running" || this.#controller)
      throw new Error("Another background operation is running");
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
            throw new Error("Review cancelled");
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
              else if (error instanceof Error && error.message === "Credential disclosure refused")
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
    const emitResult = (state: ReviewState, actionId: string) =>
      this.#emit(
        "model",
        "result",
        state.status === "cancelled" || state.status === "failed" ? state.status : "completed",
        actionId,
      );
    const run = async (
      phase: ActiveReview,
      work: () => Promise<EvaluateCodeResult | GenerateCodeSuggestionsResult>,
    ) => {
      if (this.#review !== phase || this.#model !== selected || signal.aborted) return;
      let state: ReviewState;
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
        state.issues = [...(Array.isArray(state.issues) ? state.issues : []), modelIssue];
      if (this.#closed || this.#model !== selected) return;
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
      if (phase.kind === "suggestions") {
        progress.endedAt = Date.now();
        turn.suggestions = this.#suggestions = state;
        this.#review = undefined;
        emitResult(state, phase.actionId);
        return;
      }

      const evaluation = state.report as CodeEvaluationReport | null;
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
      let suggestionState: ReviewState | undefined;
      if (suggestionsActionId) {
        suggestionState = next
          ? { ...emptyReview(), status: "running" }
          : skippedSuggestions(state.status === "cancelled");
        turn.suggestions = this.#suggestions = suggestionState;
      }
      emitResult(state, phase.actionId);
      if (next && evaluation && this.#review === next && !controller.signal.aborted) {
        this.#emit("model", "started", "started", next.actionId);
        await run(next, () => generateCodeSuggestions({ evaluation }, ports));
      } else if (suggestionsActionId && suggestionState && !next) {
        emitResult(suggestionState, suggestionsActionId);
      }
    };

    this.#emit("model", "started", "started", review.actionId);
    if ("evaluation" in input) {
      void this.#track(
        run(review, () => generateCodeSuggestions({ evaluation: input.evaluation }, ports)),
      );
      return;
    }
    const { target, request } = input;
    void this.#track(
      run(review, async () => {
        let repositories: string[] | undefined;
        if (typeof target === "string") {
          const source = await this.#pullRequestRepositories(target, signal, fetchGitHub);
          if (!source.repositories)
            return {
              ok: false,
              issues: [{ path: "$.target", code: "github_pr_unavailable", message: source.error }],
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
      }),
    );
  }
  #turnId(value: unknown): string {
    if (value === undefined) return randomUUID();
    if (
      typeof value !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(value) ||
      this.#reviewTurns.some((turn) => turn.id === value) ||
      this.#chatTurns.some((turn) => turn.id === value)
    )
      throw new Error("Invalid or duplicate turn ID");
    return value;
  }
  #requirePlan(): PlanningSession {
    if (!this.#plan) throw new Error("Create a planning session first");
    const { session, workspaceIdentity } = this.#plan;
    if (workspaceIdentity !== undefined && workspaceIdentity !== this.#workspace?.identity)
      throw new Error("Plan or workspace is not current");
    return session;
  }
  #requireModel(): ModelSelection {
    if (!this.#model) throw new Error("Select a model first");
    return this.#model;
  }
  #requireConfiguredSelection(selectionId: unknown): ConfiguredSelection {
    const model = this.#requireModel();
    if (model.mode !== "configured") throw new Error("Configured model is required");
    if (model.selectionId !== selectionId) throw new Error("Model selection does not match");
    return model;
  }
  #unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
    if (!result.ok) {
      const error = result.error;
      if (
        error &&
        typeof error === "object" &&
        "kind" in error &&
        error.kind === "model" &&
        "error" in error &&
        isModelPortError(error.error)
      ) {
        throw new Error("Configured model request failed");
      }
      throw new Error(`Planning failed: ${JSON.stringify(this.#safe(error))}`);
    }
    return result.value;
  }
  #projectResult(
    identity: string,
    result: ImplementationResult,
    permission: ExecutionPermission,
    terminalReason: WorkflowSessionEvent["reason"],
    observedReviewStatus: string,
  ): unknown {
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
    const report = {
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
    const evidence = result.evidence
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
    return this.#safe({
      identity,
      status: result.status,
      reason: result.status === "completed" ? null : reason(result.reason),
      workspaceRoot: null,
      usage: result.usage,
      evidence,
      report,
    });
  }
  #track<T>(work: Promise<T>): Promise<T> {
    this.#pendingWork.add(work);
    return work.finally(() => this.#pendingWork.delete(work));
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    this.#invalidate();
    if (this.#workspace) {
      const workspace = this.#workspace;
      this.#workspace = undefined;
      await closeWorkspaceReview(workspace);
    }
    await Promise.allSettled(this.#pendingWork);
    await Promise.all(this.#candidateCleanups);
    if (this.#candidateCleanupError) throw this.#candidateCleanupError;
  }
  dispatch(action: string, payload: unknown): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Session is closed"));
    return this.#track(this.#dispatch(action, payload));
  }
  async #dispatch(action: string, payload: unknown): Promise<unknown> {
    let candidateSecret = "";
    try {
      if (
        action === "model.configure" &&
        payload &&
        typeof payload === "object" &&
        "apiKey" in payload &&
        typeof payload.apiKey === "string"
      )
        candidateSecret = payload.apiKey;
      json(payload);
      const data = object(payload);
      if (action === "evaluation.start") {
        const selected = this.#requireConfiguredSelection(data.selectionId);
        if (data.includeSuggestions !== undefined && data.includeSuggestions !== true)
          throw new Error("includeSuggestions must be true when provided");
        const target = data.target;
        if (typeof target === "string") {
          if (
            !/^https:\/\/github\.com\/(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d*\/?$/i.test(
              target,
            )
          )
            throw new Error("Target must be a GitHub pull request URL or code snippet");
        } else {
          const snippet = object(target);
          if (
            snippet.kind !== "snippet" ||
            typeof snippet.text !== "string" ||
            !snippet.text.trim() ||
            Object.keys(snippet).some((key) => key !== "kind" && key !== "text")
          )
            throw new Error("Target must be a GitHub pull request URL or code snippet");
        }
        if (
          data.request !== undefined &&
          (typeof data.request !== "string" || !data.request.trim())
        )
          throw new Error("Request must be nonempty text");
        if ([...this.#secrets].some((key) => containsSecret([target, data.request], key)))
          throw new Error("Credential disclosure refused");
        const source = target as string | { kind: "snippet"; text: string };
        const userText =
          data.userText === undefined
            ? typeof source === "string"
              ? source
              : source.text
            : text(data.userText, "userText");
        this.#startReview(
          selected,
          {
            target: source,
            ...(typeof data.request === "string" ? { request: data.request } : {}),
            includeSuggestions: data.includeSuggestions === true,
          },
          userText,
          this.#turnId(data.turnId),
        );
        return { ok: true, state: this.snapshot() };
      }
      if (action === "suggestions.start") {
        const selected = this.#requireConfiguredSelection(data.selectionId);
        const evaluation = this.#evaluation.report as CodeEvaluationReport | null;
        if (!evaluation || !this.#evaluation.identity)
          throw new Error("A usable evaluation is required for suggestions");
        if (data.evaluationIdentity !== this.#evaluation.identity)
          throw new Error("Evaluation identity does not match the current report");
        this.#startReview(
          selected,
          { evaluation },
          data.userText === undefined ? "生成修改建议" : text(data.userText, "userText"),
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
          throw new Error("No matching review to cancel");
        this.#cancelReview(this.#review.kind === "evaluation");
        return { ok: true, state: this.snapshot() };
      }
      switch (action) {
        case "workspace.discover": {
          let root = pathText(data.root);
          if (/^[A-Za-z]:[\\/]/.test(root)) {
            if (process.platform !== "linux" || !/microsoft/i.test(release()))
              throw new Error("Windows paths require WSL and wslpath");
            try {
              const output = execFileSync("wslpath", ["-u", root], {
                timeout: 5000,
                maxBuffer: 65536,
              });
              // wslpath runs on Linux: strip its LF terminator, not path whitespace.
              root = new TextDecoder("utf-8", { fatal: true }).decode(output).replace(/\n$/, "");
              if (!root.startsWith("/")) throw new Error("invalid path");
            } catch {
              throw new Error("Windows path could not be converted by wslpath");
            }
          }
          if (!Array.isArray(data.exclusions)) throw new Error("exclusions must be an array");
          const boundToWorkspace = this.#plan?.workspaceIdentity !== undefined;
          this.#invalidate(
            !boundToWorkspace && !this.#disclosure && !!this.#plan?.session.review()?.eligible,
          );
          if (boundToWorkspace) this.#plan = undefined;
          const generation = this.#generation;
          this.#sandboxAvailable = null;
          const old = this.#workspace;
          this.#workspace = undefined;
          if (old) await closeWorkspaceReview(old);
          const review = await discoverWorkspace(root, data.exclusions as WorkspaceExclusion[]);
          if (generation !== this.#generation) {
            await closeWorkspaceReview(review);
            throw new Error("Workspace discovery was superseded");
          }
          const sandboxAvailable =
            process.platform === "linux" &&
            (await access("/usr/bin/bwrap").then(
              () => true,
              () => false,
            ));
          if (generation !== this.#generation) {
            await closeWorkspaceReview(review);
            throw new Error("Workspace discovery was superseded");
          }
          this.#sandboxAvailable = sandboxAvailable;
          this.#workspace = review;
          this.#emit("workspace", "result", "completed");
          break;
        }
        case "model.offline": {
          const targetPath = pathText(data.targetPath);
          if (typeof data.replacement !== "string") throw new Error("replacement must be a string");
          const checkDescription = text(data.checkDescription, "checkDescription");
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
          const endpoint = text(data.endpoint, "endpoint");
          const model = text(data.model, "model");
          if (typeof data.apiKey !== "string") throw new Error("apiKey must be a string");
          this.#selectConfigured({
            endpoint,
            ...(data.apiKey ? { apiKey: data.apiKey } : {}),
            config: { model },
          });
          this.#emit("model", "result", "completed");
          break;
        }
        case "model.configured": {
          if (!this.#hostModel) throw new Error("No configured model is available from the host");
          this.#selectConfigured(this.#hostModel);
          this.#emit("model", "result", "completed");
          break;
        }
        case "chat.preview": {
          const model = this.#requireModel();
          if (model.mode !== "configured") throw new Error("Offline model does not support chat");
          const messages = chatMessages(data.messages);
          if ([...this.#secrets].some((key) => containsSecret(messages, key)))
            throw new Error("Credential disclosure refused");
          if (messages.length !== 1 || messages[0]?.content !== CONNECTION_TEST_MESSAGE)
            throw new Error("Chat preview is only available for the fixed connection test");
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
            throw new Error("Disclosure preview does not match");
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
              throw new Error("Explicit authorization of this disclosure is required");
            model = previewModel;
            ({ messages, config } = pending.request);
            actionId = pending.identity;
            requestId = pending.requestId;
          } else {
            const selected = this.#requireConfiguredSelection(data.selectionId);
            messages = chatMessages(data.messages);
            if (data.includeRetainedContext === true && messages.length !== 1)
              throw new Error("Retained chat context requires a single user message");
            if ([...this.#secrets].some((key) => containsSecret(messages, key)))
              throw new Error("Credential disclosure refused");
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
            if (data.includeRetainedContext === true) {
              const retained = this.#retainedMessages(model.selectionId);
              retained.push(messages[0]!);
              messages = retained;
            }
          }
          this.#emit("model", "started", "started", actionId);
          try {
            if (controller.signal.aborted) throw new Error("Chat was superseded");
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
            if (controller.signal.aborted) throw new Error("Chat was superseded");
            if (response.kind !== "message") throw new Error("Configured model request failed");
            if (turn) {
              turn.reply = this.#safeText(response.content);
              finishChatTurn(turn, "completed");
            }
            this.#chatStatus = "completed";
            this.#activeChat = undefined;
            this.#emit("model", "result", "completed", actionId);
          } catch (error) {
            if (controller.signal.aborted) throw new Error("Chat was superseded");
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
              error: { kind: "rejected", message: this.#safe(chatFailureMessage(error)) },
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
            throw new Error("Disclosure preview does not match");
          this.#invalidateChat();
          this.#emit("model", "authorization", "denied", pending.identity);
          break;
        }
        case "chat.cancel": {
          if (!this.#activeChat || this.#activeChat.run.identity !== data.identity)
            throw new Error("No matching chat to cancel");
          this.#invalidateChat();
          break;
        }
        case "planning.fromPullRequest": {
          const id = text(data.id, "id");
          const instruction = text(data.text, "text");
          const url = text(data.url, "url");
          if (
            !/^https:\/\/github\.com\/(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}\/)[\w.-]+\/pull\/[1-9]\d*\/?$/i.test(
              url,
            )
          )
            throw new Error("Target must be a public GitHub pull request URL");
          if ([...this.#secrets].some((key) => containsSecret(data, key)))
            throw new Error("Credential disclosure refused");
          const projectSource = this.#selectedPathsSource(data.paths, data.workspaceIdentity);
          const materials = data.materials === undefined ? "" : text(data.materials, "materials");
          this.#invalidate();
          this.#plan = undefined;
          this.#evaluation = emptyEvaluation();
          this.#suggestions = emptyReview();
          const generation = this.#generation;
          const controller = new AbortController();
          this.#controller = controller;
          const run = { identity: randomUUID(), requestId: id };
          this.#planningRun = run;
          this.#emit("planning", "started", "started", run.identity);
          let readError: string | undefined;
          try {
            const access = this.#githubToken
              ? await this.#pullRequestRepositories(url, controller.signal)
              : undefined;
            if (generation !== this.#generation || controller.signal.aborted)
              throw new Error("Pull request planning was superseded");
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
                throw new Error("Pull request planning was superseded");
              const snapshot = source.snapshot;
              if (
                !snapshot.consistent ||
                snapshot.issues.some(
                  (issue) => issue.fatal || issue.code === "verification_unavailable",
                )
              )
                throw new Error("Pull request source could not be read and verified");
              if (!snapshot.items.some((item) => item.role === "target"))
                throw new Error("Pull request has no readable changed code");
              const identity = identityOf(snapshot.schema, snapshot);
              if (!identity.ok) throw new Error("Pull request source identity unavailable");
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
            if (this.#planningRun === run) {
              this.#planningRun = undefined;
              this.#controller = undefined;
              if (this.#plan) this.#emit("planning", "result", "created", run.identity);
              else this.#emit("planning", "result", "failed", run.identity, "error");
            }
          }
          if (readError !== undefined)
            return {
              ok: false,
              error: { kind: "rejected", message: this.#safe(readError) },
              state: this.snapshot(),
            };
          break;
        }
        case "planning.fromEvaluation": {
          const id = text(data.id, "id");
          const instruction = text(data.text, "text");
          if (/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/i.test(instruction))
            throw new Error(
              "A pull request must be read as the planning source, not paired with a previous evaluation",
            );
          const report = this.#evaluation.report as CodeEvaluationReport | null;
          if (!report || !this.#evaluation.identity)
            throw new Error("A usable evaluation is required for planning");
          if (data.evaluationId !== report.id || data.sourceIdentity !== report.sourceIdentity)
            throw new Error("Evaluation identity does not match the current planning source");
          const evaluationIdentity = this.#evaluation.identity;
          const advice = this.#suggestions.report as CodeSuggestionReport | null;
          const linkedAdvice =
            advice &&
            ["completed", "partial"].includes(this.#suggestions.status) &&
            advice.evaluationIdentity === evaluationIdentity
              ? advice
              : null;
          const projectSource = this.#selectedPathsSource(data.paths, data.workspaceIdentity);
          const conversation =
            data.conversation === undefined ? "" : text(data.conversation, "conversation");
          const materials = data.materials === undefined ? "" : text(data.materials, "materials");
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
          const id = text(data.id, "id");
          const inputs = data.inputs as PlanningInputs;
          if (inputs?.sources?.some((source) => source.locator === "selected-workspace"))
            throw new Error("Invalid selected project paths");
          const projectSource = this.#selectedPathsSource(data.paths, data.workspaceIdentity);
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
            throw new Error("Plan identity or revision does not match");
          const model = this.#requireModel();
          if (data.instructions !== undefined && typeof data.instructions !== "string")
            throw new Error("instructions must be a string");
          const instructions = (data.instructions as string | undefined) ?? "";
          let resolution: WorkflowDecision | undefined;
          if (data.resolution !== undefined) {
            const { planId, revision, planIdentity, conflictIds } = object(data.resolution);
            const decision = validateWorkflowDecision({
              schema: "workflow-decision/v1",
              action: "resolve",
              planId,
              revision,
              planIdentity,
              conflictIds,
              hostDecisionRef: `local:resolve:${randomUUID()}`,
            });
            if (!decision.ok) throw new Error("Invalid conflict resolution");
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
              (key) =>
                containsSecret(preview.request, key) ||
                containsSecret(messages, key) ||
                containsSecretKey(preview.request, key),
            )
          )
            throw new Error("Credential disclosure refused");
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
            throw new Error("Disclosure preview does not match");
          this.#disclosure = undefined;
          this.#emit("disclosure", "authorization", "denied");
          break;
        }
        case "planning.authorize": {
          const pending = this.#disclosure;
          const model = this.#requireModel();
          if (!pending || pending.identity !== data.identity || pending.requestId !== null)
            throw new Error("Disclosure preview does not match");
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
            throw new Error("Explicit authorization of this disclosure is required");
          this.#invalidateChat();
          // An unused execution session owns the pinned source for this same planning session.
          this.#clearExecution(true);
          const plan = this.#requirePlan();
          const generation = ++this.#generation;
          const controller = new AbortController();
          this.#controller = controller;
          const run = { identity: randomUUID(), requestId: pending.requestId };
          this.#planningRun = run;
          this.#disclosure = undefined;
          this.#emit("planning", "started", "started", run.identity);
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
            if (generation !== this.#generation || this.#planningRun !== run)
              throw new Error("Planning was superseded");
            if (!result.ok && result.error.kind === "response")
              throw new Error(
                "Model returned an invalid plan proposal. Preview and authorize a new request to retry.",
              );
            this.#unwrap(result);
          } catch (error) {
            if (this.#planningRun === run) {
              this.#planningRun = undefined;
              this.#controller = undefined;
              this.#emit("planning", "result", "failed", run.identity, "error");
            }
            throw error;
          }
          this.#planningRun = undefined;
          this.#controller = undefined;
          this.#invalidateChat();
          this.#emit("planning", "result", "completed", run.identity);
          break;
        }
        case "planning.stop": {
          const run = this.#planningRun;
          const controller = this.#controller;
          if (!run || !controller) throw new Error("No planning operation is running");
          if (run.identity !== data.identity) throw new Error("No matching planning run to stop");
          this.#generation++;
          this.#controller = undefined;
          this.#planningRun = undefined;
          controller.abort();
          this.#plan?.session.revokeModelDisclosure();
          this.#emit("planning", "result", "cancelled", run.identity);
          break;
        }
        case "planning.confirm": {
          if (!Number.isSafeInteger(data.revision)) throw new Error("revision must be an integer");
          this.#unwrap(
            this.#requirePlan().confirm(
              text(data.identity, "identity") as Identity,
              data.revision as number,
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
            throw new Error("Plan identity or revision does not match");
          this.#clearExecution(true);
          const decisionRef = `local:reject:${randomUUID()}`;
          this.#unwrap(
            review.status === "confirmed" ? plan.revoke(decisionRef) : plan.invalidate(decisionRef),
          );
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
          if (!this.#workspace) throw new Error("Discover a workspace first");
          if (!this.#sandboxAvailable) throw new Error("Linux bubblewrap is unavailable");
          if (this.#executionStatus === "running" || this.#planningRun)
            throw new Error("Another background operation is running");
          this.#clearExecution(true);
          const permissionData = object(data.permission);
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
          if (Object.keys(permissionData).some((key) => !permissionKeys.includes(key)))
            throw new Error("Unsupported permission or resource limit");
          if (data.verification === undefined)
            throw new Error("Independent verification is required");
          let permission = data.permission as ExecutionPermission;
          if (!permission || permission.modelRecipient !== model.recipient)
            throw new Error("Model recipient does not match selected model");
          let verification: VerificationConfiguration | undefined;
          if (data.verification !== undefined) {
            const v = object(data.verification);
            if (!Array.isArray(v.checks)) throw new Error("checks must be an array");
            if (model.offline) {
              if (v.review !== undefined)
                throw new Error("Offline review uses only the fixed local checker");
              const offline = model.offline;
              if (
                permission.readPaths.length !== 1 ||
                permission.readPaths[0] !== offline.targetPath ||
                !permission.disclosures.includes("file-content")
              )
                throw new Error(
                  "Offline review requires file-content disclosure for exactly the selected file",
                );
              if (v.checks.length !== 1)
                throw new Error("Offline review requires exactly one independent check");
              const checkId = text(object(v.checks[0]).id, "check id");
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
              this.#checker = checker;
              verification = {
                checks: v.checks as VerificationConfiguration["checks"],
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
              if (!config || !this.#hostModel) throw new Error("Configured model is unavailable");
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
                throw new Error("At least one approved check is required");
              const criteria = v.checks.map((raw, index) => {
                const check = object(raw);
                const id = text(check.id, "check id");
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
              const review = v.review === undefined ? {} : object(v.review);
              const input = review.input === undefined ? {} : object(review.input);
              if (input.method !== undefined) {
                const requested = identityOf("local-review-method/v1", input.method);
                const actual = identityOf("local-review-method/v1", method);
                if (!requested.ok || !actual.ok || requested.identity !== actual.identity)
                  throw new Error("Review method differs from the host model");
              }
              verification = {
                checks: v.checks as VerificationConfiguration["checks"],
                review: {
                  input: {
                    ...input,
                    definition: input.definition ?? definition,
                    method,
                  } as VerificationConfiguration["review"]["input"],
                  ports: { model: model.model },
                  ...(review.gate === undefined
                    ? {}
                    : {
                        gate: review.gate as NonNullable<
                          VerificationConfiguration["review"]["gate"]
                        >,
                      }),
                },
              };
            }
            const identity = verificationIdentity(verification);
            if (
              permission.verificationIdentity !== undefined &&
              permission.verificationIdentity !== identity
            )
              throw new Error("Verification identity does not match configuration");
            permission = { ...permission, verificationIdentity: identity };
          }
          this.#execution ??= new ControlledExecutionSession(plan, this.#workspace);
          this.#proposal = {
            ...this.#execution.propose(permission, verification),
            // Identical permission content can be proposed and authorized again.
            transactionId: randomUUID(),
          };
          this.#verification = verification
            ? {
                checks: verification.checks,
                review: {
                  input: verification.review.input,
                  ...(verification.review.gate === undefined
                    ? {}
                    : { gate: verification.review.gate }),
                },
              }
            : null;
          this.#executionStatus = "proposed";
          this.#emit("execution", "proposed", "proposed");
          break;
        }
        case "execution.authorize": {
          if (!this.#execution || !this.#proposal || this.#executionStatus !== "proposed")
            throw new Error("No execution proposal");
          if (data.identity !== this.#proposal.transactionId)
            throw new Error("Permission identity mismatch");
          this.#execution.authorize(
            this.#proposal.identity,
            this.#requireModel().model,
            text(data.decisionRef, "decisionRef"),
            this.#checker,
          );
          this.#executionStatus = "authorized";
          this.#emit("execution", "authorization", "allowed");
          break;
        }
        case "execution.run": {
          if (this.#review?.controller.signal.aborted === false)
            throw new Error("Another background operation is running");
          if (!this.#execution || !this.#proposal || this.#executionStatus !== "authorized")
            throw new Error("Execution has not been authorized");
          if (data.identity !== this.#proposal.transactionId)
            throw new Error("Permission identity mismatch");
          const execution = this.#execution;
          const permission = this.#proposal.permission;
          const model = this.#requireModel();
          const generation = this.#generation;
          const controller = new AbortController();
          this.#controller = controller;
          this.#executionStatus = "running";
          this.#emit("execution", "started", "started");
          const runId = randomUUID();
          let terminalReason: WorkflowSessionEvent["reason"] = null;
          let terminalStatus: string | undefined;
          let observedReviewStatus = "unavailable";
          try {
            const result = await execution.implement({
              model: model.model,
              sandbox: createBubblewrapSandbox(),
              runId,
              signal: controller.signal,
              ...(model.mode === "configured"
                ? {
                    authorizeModelCall: (id: string, request: ModelRequest) =>
                      this.#previewExecutionCall(
                        this.#actionId("model", `${runId}:${id}`),
                        model,
                        request,
                        permission.expiresAt,
                      ),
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
            const current = generation === this.#generation && this.#execution === execution;
            if (result.removeWorkspace) {
              const remaining = Math.min(MAX_CANDIDATE_AGE_MS, permission.expiresAt - Date.now());
              if (current && result.workspaceRoot && remaining > 0) {
                this.#candidate = {
                  root: result.workspaceRoot,
                  remove: result.removeWorkspace,
                  timer: setTimeout(() => this.#releaseCandidate(), remaining),
                };
                this.#candidate.timer.unref();
              } else this.#removeCopy(result.removeWorkspace);
            }
            const projected = this.#projectResult(
              runId,
              result,
              permission,
              terminalReason,
              observedReviewStatus,
            );
            if (current) {
              this.#pendingDiff = result.diff.status === "available" ? result.diff.text : null;
              this.#controller = undefined;
              this.#executionStatus = result.status;
              this.#result = projected;
              this.#workspace = undefined;
              this.#execution = undefined;
            } else this.#archiveResult(projected);
            if (terminalStatus)
              this.#emit("terminal", "terminal", terminalStatus, undefined, terminalReason);
          } catch (error) {
            if (this.#execution === execution) {
              this.#releaseCandidate();
              this.#controller = undefined;
              void this.#track(execution.close());
              this.#workspace = undefined;
              this.#execution = undefined;
              this.#executionStatus = controller.signal.aborted ? "cancelled" : "failed";
              this.#result = {
                identity: runId,
                status: this.#executionStatus,
                report: null,
                evidence: null,
              };
            }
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
          const pending = this.#executionDisclosure;
          if (!pending || pending.identity !== data.identity || this.#executionStatus !== "running")
            throw new Error("Disclosure preview does not match");
          if (Date.now() >= pending.expiresAt) {
            pending.decide(false);
            throw new Error("Disclosure preview does not match");
          }
          const allowed = action === "execution.disclosure.allow";
          pending.decide(allowed);
          break;
        }
        case "execution.cancel": {
          if (
            !this.#execution ||
            !this.#proposal ||
            this.#executionStatus === "cancelled" ||
            this.#controller?.signal.aborted
          )
            throw new Error("No execution to cancel");
          if (data.identity !== this.#proposal.transactionId)
            throw new Error("Permission identity mismatch");
          this.#executionDisclosure?.decide(false);
          this.#controller?.abort();
          this.#execution.revoke();
          const running = this.#executionStatus === "running";
          if (!running) this.#executionStatus = "cancelled";
          this.#emit("execution", "authorization", "denied");
          if (!running) this.#emit("terminal", "terminal", "cancelled", undefined, "revoked");
          break;
        }
        case "report.reveal": {
          if (
            data.allowFullCandidateDiff !== true ||
            this.#pendingDiff === null ||
            !this.#result ||
            typeof this.#result !== "object"
          )
            throw new Error("Explicit local diff approval is required");
          const result = this.#result as Record<string, unknown>;
          if (typeof data.identity !== "string" || data.identity !== result.identity)
            throw new Error("Report identity mismatch");
          const report = object(result.report);
          this.#result = {
            ...result,
            report: { ...report, diff: this.#safe(this.#pendingDiff), diffUnavailable: null },
          };
          this.#diffRevealed = true;
          this.#emit("disclosure", "authorization", "allowed");
          break;
        }
        default:
          throw new Error("Unknown action");
      }
      if (this.#candidateCleanups.size) await Promise.all(this.#candidateCleanups);
      return { ok: true, state: this.snapshot() };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const safe = [
        "Windows paths require WSL and wslpath",
        "Windows path could not be converted by wslpath",
        "Target must be a GitHub pull request URL or code snippet",
        "Target must be a public GitHub pull request URL",
        "Pull request planning was superseded",
        "Pull request source could not be read and verified",
        "Pull request has no readable changed code",
        "Pull request source identity unavailable",
        "A pull request must be read as the planning source, not paired with a previous evaluation",
        "Request must be nonempty text",
        "Configured model is required",
        "Model selection does not match",
        "includeSuggestions must be true when provided",
        "Another background operation is running",
        "A usable evaluation is required for suggestions",
        "Evaluation identity does not match the current report",
        "A usable evaluation is required for planning",
        "Evaluation identity does not match the current planning source",
        "Invalid selected project paths",
        "No matching review to cancel",
        "No matching chat to cancel",
        "No matching planning run to stop",
        "Configured model request failed",
        "Invalid bearer credential",
        "API key conflicts with the session protocol",
        "Secure source reading requires Linux openat2",
        "Project root must be absolute",
        "A nonempty path is required",
        "Invalid path encoding",
        "Excluded path does not exactly match a Git candidate",
        "Project paths must not contain CR or LF",
        "Unsupported Git path (including CR or LF)",
        "Project root must not traverse symbolic links",
        "Expected Git project root",
        "Invalid exclusion",
        "Unmerged Git index entries are unsupported",
        "Git index contains assume-unchanged or skip-worktree entries",
        "Project root changed during discovery",
        "Git metadata changed during discovery",
        "No configured model is available from the host",
        "Create a planning session first",
        "Linux bubblewrap is unavailable",
        "Select a model first",
        "Discover a workspace first",
        "Disclosure preview does not match",
        "Invalid approval request ID",
        "Explicit authorization of this disclosure is required",
        "No execution proposal",
        "Execution has not been authorized",
        "No execution to cancel",
        "Unknown action",
        "Workspace discovery was superseded",
        "Planning was superseded",
        "No planning operation is running",
        "Model returned an invalid plan proposal. Preview and authorize a new request to retry.",
        "Invalid conflict resolution",
        "Invalid or duplicate turn ID",
        "Plan identity or revision does not match",
        "Offline model does not support chat",
        "Chat preview is only available for the fixed connection test",
        "Chat messages must be a nonempty array",
        "Invalid chat message",
        "Chat must end with a user message",
        "Credential disclosure refused",
        "Chat was superseded",
        "Only JSON values are accepted",
        "Expected a JSON object",
        "Offline review requires file-content disclosure for exactly the selected file",
        "Offline review requires exactly one independent check",
        "Verification identity does not match configuration",
        "Unsupported permission or resource limit",
        "Unsupported or missing limits",
        "All supported limits must be positive safe integers",
        "Invalid or expired permission",
        "Independent verification is required",
        "At least one approved check is required",
        "Offline review uses only the fixed local checker",
        "Review method differs from the host model",
        "Explicit local diff approval is required",
        "Report identity mismatch",
        "Permission identity mismatch",
        "Plan or workspace is not current",
        "Plan is no longer eligible",
        "A real user decision reference is required",
        "Model recipient does not match selected model",
      ];
      const rejected = redact(
        {
          ok: false,
          error: {
            kind: "rejected",
            message: this.#safeText(
              safe.includes(message)
                ? message
                : "Action rejected: invalid input, unavailable prerequisite, or authorization mismatch",
            ),
          },
          state: this.snapshot(),
        },
        candidateSecret,
      );
      const normalized = candidateSecret.trim();
      return normalized === candidateSecret ? rejected : redact(rejected, normalized);
    }
  }
}
