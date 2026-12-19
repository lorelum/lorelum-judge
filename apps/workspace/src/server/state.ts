import type {
  DeveloperReport,
  ModelMessage,
  ModelReasoningEffort,
  ModelThinkingMode,
  ModelWireApi,
  PrFileCategory,
  PrOverview,
  PrSnapshot,
  ReviewCheckpoint,
  ReviewPlan,
  ReviewTier,
  ThemeFailureInfo,
  ThemeStatus,
} from "@judge/core";

export type GitHubAuthSource = "none" | "manual" | "gh-cli";

export interface ModelRunIdentity {
  readonly endpoint: string;
  readonly model: string;
  readonly wireApi: ModelWireApi;
  readonly thinkingMode: ModelThinkingMode;
  readonly reasoningEffort?: ModelReasoningEffort;
}

export interface PublicModelConfig {
  readonly configured: boolean;
  readonly endpoint: string;
  readonly model: string;
  readonly wireApi: ModelWireApi;
  readonly thinkingMode: ModelThinkingMode;
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly hasApiKey: boolean;
}

export interface ThemeProgressView {
  readonly id: string;
  readonly title: string;
  readonly category: PrFileCategory;
  readonly fileCount: number;
  readonly estimatedChars: number;
  readonly status: ThemeStatus;
  readonly issueCount: number;
  readonly durationMs?: number;
  readonly failureMessage?: string;
}

export interface LiveHeartbeatView {
  readonly themeId: string;
  readonly phase: "connecting" | "thinking" | "generating";
  readonly httpStatus?: number;
  readonly format?: "SSE" | "JSON" | "other";
  readonly bytesReceived: number;
  readonly sseEventCount: number;
  readonly publicTextChars: number;
  readonly lastEventAt: number;
}

export interface FailureCardView {
  readonly title: string;
  readonly summary: string;
  readonly nextStep: string;
  readonly code: string;
  readonly stage: string;
  readonly canResume: boolean;
  readonly retryAfterSeconds?: number;
  readonly cooldownUntilMs?: number;
  readonly technicalDetails: string;
}

export type ActiveRunStatus =
  | "idle"
  | "fetching"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled";

export interface ActiveRunView {
  readonly runId: string;
  readonly pullUrl: string;
  readonly tier: ReviewTier;
  readonly focus?: string;
  readonly status: ActiveRunStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly overview?: PrOverview;
  readonly themes: readonly ThemeProgressView[];
  readonly currentThemeId?: string;
  readonly heartbeat?: LiveHeartbeatView;
  readonly githubRequestCount: number;
  readonly modelRequestCount: number;
  readonly report?: DeveloperReport;
  readonly reportMarkdown?: string;
  readonly failureCard?: FailureCardView;
}

export interface ChatMessageView {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: number;
  readonly runId?: string;
}

export interface ResumeBundle {
  readonly runId: string;
  readonly snapshot: PrSnapshot;
  readonly plan: ReviewPlan;
  readonly checkpoint: ReviewCheckpoint;
  readonly modelIdentity: ModelRunIdentity;
  readonly githubRequestCount: number;
  readonly modelRequestCount: number;
  readonly startedAt: number;
}

export interface FollowUpContext {
  readonly runId: string;
  readonly report: DeveloperReport;
  readonly modelIdentity: ModelRunIdentity;
  readonly history: ModelMessage[];
}

export interface PublicWorkspaceState {
  readonly model: PublicModelConfig;
  readonly github: {
    readonly configured: boolean;
    readonly source: GitHubAuthSource;
  };
  readonly busy: boolean;
  readonly cooldownUntilMs?: number;
  readonly cooldownRemainingSeconds: number;
  readonly activeRun?: ActiveRunView;
  readonly messages: readonly ChatMessageView[];
  readonly canFollowUp: boolean;
  readonly journalUnavailable: boolean;
}

export type HealthLightStatus = "pass" | "fail" | "skipped";

export interface HealthLightItem {
  readonly status: HealthLightStatus;
  readonly summary: string;
  readonly durationMs?: number;
}

export interface ModelHealthCheckReport {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly model: string;
  readonly endpoint: string;
  readonly wireApi: ModelWireApi;
  readonly thinkingMode: ModelThinkingMode;
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly lights: {
    readonly auth: HealthLightItem;
    readonly stream: HealthLightItem;
    readonly structured: HealthLightItem;
  };
  readonly requestId?: string;
  readonly errorCode?: string;
}

export interface SanitizedRunRecord {
  readonly runId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
  readonly prNumber: number;
  readonly prTitle: string;
  readonly pullUrl: string;
  readonly shortRange: string;
  readonly tier: ReviewTier;
  readonly model: string;
  readonly wireApi: ModelWireApi;
  readonly thinkingMode: ModelThinkingMode;
  readonly endpoint: string;
  readonly badge: DeveloperReport["badge"];
  readonly totalChangedPaths: number;
  readonly collectedPaths: number;
  readonly reviewedPaths: number;
  readonly issueCount: number;
  readonly githubRequestCount: number;
  readonly modelRequestCount: number;
  readonly failure?: {
    readonly code: string;
    readonly stage: string;
    readonly httpStatus?: number;
    readonly upstreamCode?: string;
    readonly requestId?: string;
    readonly retryAfterSeconds?: number;
    readonly sanitizedReasons?: readonly string[];
  };
  readonly copyableText: string;
}

export function sameModelIdentity(a: ModelRunIdentity, b: ModelRunIdentity): boolean {
  return (
    a.endpoint === b.endpoint &&
    a.model === b.model &&
    a.wireApi === b.wireApi &&
    a.thinkingMode === b.thinkingMode &&
    a.reasoningEffort === b.reasoningEffort
  );
}

/**
 * 本机工作区进程内存状态容器。
 * 硬性安全约束：
 * - API 密钥与 GitHub Token 仅保存在本类私有字段中，永不出现在公开状态快照、SSE 事件或磁盘记录里；
 * - 修改模型配置时立刻使旧的续跑检查点与追问上下文失效，防止跨配置混拼。
 */
export class WorkspaceStateStore {
  private modelIdentity: ModelRunIdentity | undefined;
  private apiKey: string | undefined;
  private githubToken: string | undefined;
  private githubSource: GitHubAuthSource = "none";

  private readonly cooldownByRecipient = new Map<string, number>();
  private activeRun: ActiveRunView | undefined;
  private resumeBundle: ResumeBundle | undefined;
  private followUpContext: FollowUpContext | undefined;
  private readonly messages: ChatMessageView[] = [];
  private currentAbort: AbortController | undefined;
  private busyFlag = false;
  private journalUnavailableFlag = false;
  private msgSeq = 0;

  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* 单个 SSE 监听异常不影响其他订阅者 */
      }
    }
  }

  getNow(): number {
    return this.now();
  }

  isBusy(): boolean {
    return this.busyFlag;
  }

  beginOperation(): AbortController {
    if (this.busyFlag) {
      throw new Error("当前已有审查或追问正在进行中，请等待完成或先点击停止。");
    }
    this.busyFlag = true;
    this.currentAbort = new AbortController();
    this.notify();
    return this.currentAbort;
  }

  endOperation(): void {
    this.busyFlag = false;
    this.currentAbort = undefined;
    this.notify();
  }

  abortCurrentOperation(): boolean {
    if (!this.busyFlag || !this.currentAbort) return false;
    this.currentAbort.abort();
    return true;
  }

  /** 等待当前运行中的任务收尾退出 busy 状态（带上限保护，避免 stop 响应返回过期的 running 快照） */
  waitUntilIdle(timeoutMs = 1500): Promise<void> {
    if (!this.busyFlag) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const unsubscribe = this.subscribe(() => {
        if (!this.busyFlag) done();
      });
      const timer = setTimeout(done, timeoutMs);
    });
  }

  setModelConfig(input: {
    readonly endpoint: string;
    readonly model: string;
    readonly wireApi: ModelWireApi;
    readonly thinkingMode: ModelThinkingMode;
    readonly reasoningEffort?: ModelReasoningEffort;
    readonly apiKey?: string;
    readonly clearApiKey?: boolean;
  }): void {
    const nextIdentity: ModelRunIdentity = {
      endpoint: input.endpoint,
      model: input.model,
      wireApi: input.wireApi,
      thinkingMode: input.thinkingMode,
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    };
    const endpointChanged =
      this.modelIdentity !== undefined && this.modelIdentity.endpoint !== nextIdentity.endpoint;
    const identityChanged =
      !this.modelIdentity || !sameModelIdentity(this.modelIdentity, nextIdentity);

    this.modelIdentity = nextIdentity;
    if (input.clearApiKey) {
      this.apiKey = undefined;
    } else if (input.apiKey !== undefined && input.apiKey.length > 0) {
      this.apiKey = input.apiKey;
    } else if (endpointChanged) {
      // 更换接收方端点且未提交新密钥时强制清空旧密钥，防止把 A 接收方的凭据误发给 B 接收方
      this.apiKey = undefined;
    }

    // 只要模型、端点、协议或思考配置发生变化，旧报告续跑与追问上下文立即失效
    if (identityChanged) {
      this.invalidateReportContext();
    }
    this.notify();
  }

  getModelCredentials(): { readonly identity?: ModelRunIdentity; readonly apiKey?: string } {
    return {
      ...(this.modelIdentity ? { identity: this.modelIdentity } : {}),
      ...(this.apiKey ? { apiKey: this.apiKey } : {}),
    };
  }

  setGitHubAuth(source: GitHubAuthSource, token?: string): void {
    if (source === "none") {
      this.githubSource = "none";
      this.githubToken = undefined;
    } else if (source === "manual") {
      this.githubSource = token ? "manual" : "none";
      this.githubToken = token || undefined;
    } else {
      this.githubSource = "gh-cli";
      this.githubToken = undefined;
    }
    this.notify();
  }

  getGitHubAuth(): { readonly source: GitHubAuthSource; readonly manualToken?: string } {
    return {
      source: this.githubSource,
      ...(this.githubToken ? { manualToken: this.githubToken } : {}),
    };
  }

  setRecipientCooldown(endpoint: string, retryAfterSeconds: number): number {
    if (retryAfterSeconds <= 0) return this.now();
    const until = this.now() + retryAfterSeconds * 1000;
    const prev = this.cooldownByRecipient.get(endpoint) ?? 0;
    const finalUntil = Math.max(prev, until);
    this.cooldownByRecipient.set(endpoint, finalUntil);
    this.notify();
    return finalUntil;
  }

  getCooldownInfo(endpoint?: string): {
    readonly untilMs?: number;
    readonly remainingSeconds: number;
  } {
    const target = endpoint ?? this.modelIdentity?.endpoint;
    if (!target) return { remainingSeconds: 0 };
    const until = this.cooldownByRecipient.get(target);
    if (!until) return { remainingSeconds: 0 };
    const diffMs = until - this.now();
    if (diffMs <= 0) {
      this.cooldownByRecipient.delete(target);
      return { remainingSeconds: 0 };
    }
    return { untilMs: until, remainingSeconds: Math.ceil(diffMs / 1000) };
  }

  invalidateReportContext(): void {
    this.resumeBundle = undefined;
    this.followUpContext = undefined;
    if (this.activeRun?.failureCard?.canResume) {
      this.activeRun = {
        ...this.activeRun,
        failureCard: {
          ...this.activeRun.failureCard,
          canResume: false,
          nextStep: "模型或审查配置已变更，请重新发送 PR 链接发起新一轮审查。",
        },
      };
    }
  }

  setActiveRun(run: ActiveRunView | undefined): void {
    this.activeRun = run;
    this.notify();
  }

  patchActiveRun(updater: (prev: ActiveRunView) => ActiveRunView): void {
    if (!this.activeRun) return;
    this.activeRun = updater(this.activeRun);
    this.notify();
  }

  getActiveRun(): ActiveRunView | undefined {
    return this.activeRun;
  }

  setResumeBundle(bundle: ResumeBundle | undefined): void {
    this.resumeBundle = bundle;
  }

  getResumeBundle(): ResumeBundle | undefined {
    return this.resumeBundle;
  }

  setFollowUpContext(ctx: FollowUpContext | undefined): void {
    this.followUpContext = ctx;
    this.notify();
  }

  getFollowUpContext(): FollowUpContext | undefined {
    return this.followUpContext;
  }

  appendMessage(role: ChatMessageView["role"], text: string, runId?: string): ChatMessageView {
    const msg: ChatMessageView = {
      id: `msg-${++this.msgSeq}`,
      role,
      text,
      createdAt: this.now(),
      ...(runId ? { runId } : {}),
    };
    this.messages.push(msg);
    if (this.messages.length > 60) {
      this.messages.splice(0, this.messages.length - 60);
    }
    this.notify();
    return msg;
  }

  setJournalUnavailable(unavailable: boolean): void {
    if (this.journalUnavailableFlag !== unavailable) {
      this.journalUnavailableFlag = unavailable;
      this.notify();
    }
  }

  getPublicSnapshot(): PublicWorkspaceState {
    const cooldown = this.getCooldownInfo();
    const canFollowUp =
      this.followUpContext !== undefined &&
      this.modelIdentity !== undefined &&
      sameModelIdentity(this.followUpContext.modelIdentity, this.modelIdentity);

    return {
      model: this.modelIdentity
        ? {
            configured: true,
            endpoint: this.modelIdentity.endpoint,
            model: this.modelIdentity.model,
            wireApi: this.modelIdentity.wireApi,
            thinkingMode: this.modelIdentity.thinkingMode,
            ...(this.modelIdentity.reasoningEffort
              ? { reasoningEffort: this.modelIdentity.reasoningEffort }
              : {}),
            hasApiKey: Boolean(this.apiKey),
          }
        : {
            configured: false,
            endpoint: "",
            model: "",
            wireApi: "chat_completions",
            thinkingMode: "default",
            hasApiKey: false,
          },
      github: {
        configured: this.githubSource !== "none",
        source: this.githubSource,
      },
      busy: this.busyFlag,
      ...(cooldown.untilMs !== undefined ? { cooldownUntilMs: cooldown.untilMs } : {}),
      cooldownRemainingSeconds: cooldown.remainingSeconds,
      ...(this.activeRun ? { activeRun: this.activeRun } : {}),
      messages: [...this.messages],
      canFollowUp,
      journalUnavailable: this.journalUnavailableFlag,
    };
  }
}

export function formatFailureTechnicalDetails(
  themeTitle: string,
  failure: ThemeFailureInfo,
): string {
  const lines: string[] = [
    `主题：${themeTitle}`,
    `失败类型：${failure.kind}`,
    `诊断码：${failure.code}`,
    `阶段：${failure.stage}`,
  ];
  if (failure.httpStatus !== undefined) lines.push(`HTTP 状态：${failure.httpStatus}`);
  if (failure.upstreamCode) lines.push(`上游错误码：${failure.upstreamCode}`);
  if (failure.retryAfterSeconds !== undefined) {
    lines.push(`上游建议冷却：${failure.retryAfterSeconds} 秒`);
  }
  if (failure.requestId) lines.push(`请求 ID：${failure.requestId}`);
  if (failure.sanitizedReasons && failure.sanitizedReasons.length > 0) {
    lines.push(`校验原因：${failure.sanitizedReasons.join("；")}`);
  }
  return lines.join("\n");
}
