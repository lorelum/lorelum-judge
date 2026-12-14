import {
  buildFollowUpMessages,
  buildReviewPlan,
  callOpenAiModel,
  type DeveloperReport,
  executeReviewPlan,
  fetchPublicPrSnapshot,
  formatDeveloperReportMarkdown,
  type ModelCallOptions,
  ModelClientError,
  type ModelStreamHeartbeat,
  type PrSnapshot,
  parsePublicPrUrl,
  type ReviewPlan,
  type ReviewTier,
  SourceError,
  type ThemeFailureInfo,
} from "@judge/core";
import { type RunJournalStore, toSanitizedFailure } from "./diagnostics.js";
import {
  type ActiveRunStatus,
  type FailureCardView,
  formatFailureTechnicalDetails,
  type ModelRunIdentity,
  sameModelIdentity,
  type ThemeProgressView,
  type WorkspaceStateStore,
} from "./state.js";

export type ParsedUserIntent =
  | { readonly kind: "review"; readonly pullUrl: string; readonly focus?: string }
  | { readonly kind: "follow_up"; readonly question: string }
  | { readonly kind: "error"; readonly message: string };

const PR_URL_GLOBAL = /https?:\/\/github\.com\/[^\s<>()]+?\/pull\/\d+(?:[^\s<>()]*)?/gi;

const GENERIC_FILLER_PATTERN =
  /^(?:please\s+)?(?:review|check|audit|evaluate|帮我|请)?\s*(?:审查|评价|看看|看一下|检查)?\s*(?:一下|下)?\s*(?:这个|该|此)?\s*(?:pr|pull\s*request)?\s*[:：\-—]*$/i;

/**
 * 轻量解析用户输入：
 * - 包含单个公开 GitHub PR 链接 → 直审意图（自动提取剥离通用动词后的显式 focus）；
 * - 不含 PR 链接 → 审后追问意图；
 * - 包含多个不同 PR 链接或非法 GitHub PR 链接 → 返回明确错误提示。
 */
export function parseUserIntent(rawText: string): ParsedUserIntent {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { kind: "error", message: "输入内容不能为空。" };
  }

  const matches = trimmed.match(PR_URL_GLOBAL) ?? [];
  if (matches.length === 0) {
    return { kind: "follow_up", question: trimmed };
  }

  const normalizedSet = new Set<string>();
  let canonicalUrl = "";
  for (const rawUrl of matches) {
    const cleaned = rawUrl.replace(/[.,;!?，。；！？、]+$/, "");
    const parsed = parsePublicPrUrl(cleaned);
    if (!parsed) {
      return { kind: "error", message: "PR 链接格式无效，请输入公开的 GitHub PR 链接。" };
    }
    normalizedSet.add(parsed.canonicalUrl);
    canonicalUrl = parsed.canonicalUrl;
  }

  if (normalizedSet.size > 1) {
    return { kind: "error", message: "一次只支持审查一个公开 PR，请分开提交。" };
  }

  const remainder = trimmed
    .replace(PR_URL_GLOBAL, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[:：,，。.\-—]+|[:：,，。.\-—]+$/g, "")
    .trim();

  const focus =
    remainder.length > 0 && !GENERIC_FILLER_PATTERN.test(remainder) ? remainder : undefined;

  return {
    kind: "review",
    pullUrl: canonicalUrl,
    ...(focus ? { focus } : {}),
  };
}

export interface RunnerDependencies {
  readonly store: WorkspaceStateStore;
  readonly journal: RunJournalStore;
  readonly modelFetch?: ModelCallOptions["fetch"];
  readonly githubFetch?: typeof globalThis.fetch;
  readonly resolveGhToken?: () => string | undefined;
  readonly heartbeatThrottleMs?: number;
  readonly themeTimeoutMs?: number;
  readonly themeIdleTimeoutMs?: number;
  readonly maxThemeChars?: number;
}

export class RunnerHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly cooldownUntilMs?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    extra?: { readonly retryAfterSeconds?: number; readonly cooldownUntilMs?: number },
  ) {
    super(message);
    this.status = status;
    this.code = code;
    if (extra?.retryAfterSeconds !== undefined) this.retryAfterSeconds = extra.retryAfterSeconds;
    if (extra?.cooldownUntilMs !== undefined) this.cooldownUntilMs = extra.cooldownUntilMs;
  }
}

export function defaultResolveGhToken(): string | undefined {
  try {
    const proc = Bun.spawnSync(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode === 0) {
      const token = proc.stdout.toString("utf8").trim();
      return token || undefined;
    }
  } catch {
    /* 未安装 gh CLI 时静默退回匿名公开访问 */
  }
  return undefined;
}

function buildThemeProgressList(plan: ReviewPlan): ThemeProgressView[] {
  return plan.themes.map((t) => ({
    id: t.id,
    title: t.title,
    category: t.category,
    fileCount: t.paths.length,
    estimatedChars: t.estimatedChars,
    status: "pending",
    issueCount: 0,
  }));
}

function buildFailureCard(
  themeTitle: string,
  failure: ThemeFailureInfo,
  canResume: boolean,
  cooldownUntilMs?: number,
): FailureCardView {
  let summary = failure.message;
  let nextStep = "点击「从中断处继续」即可只补跑未完成主题，不重拉 GitHub。";

  if (failure.code === "rate_limited") {
    summary =
      failure.retryAfterSeconds !== undefined
        ? `模型服务触发限流（HTTP ${failure.httpStatus ?? 429}），上游建议 ${failure.retryAfterSeconds} 秒后继续。`
        : "模型服务触发限流或并发请求数已达上限，已立即停止后续主题且未自动重试。";
    nextStep =
      failure.retryAfterSeconds !== undefined
        ? `请等待 ${failure.retryAfterSeconds} 秒冷却结束后，点击「从中断处继续」只补跑未完成主题。`
        : "请确认没有其他任务共用同一密钥后，点击「从中断处继续」只补跑未完成主题。";
  } else if (failure.code === "auth_failed") {
    nextStep = "请打开右上角「模型设置」核对 API 密钥与权限后再重新发起。";
  } else if (failure.kind === "verify") {
    nextStep =
      "点击「从中断处继续」重跑该失败主题；若连续校验失败，可打开顶栏「诊断」运行一键体检。";
  }

  return {
    title: `主题「${themeTitle}」未能完成`,
    summary,
    nextStep,
    code: failure.code,
    stage: failure.stage,
    canResume: canResume && failure.code !== "auth_failed",
    ...(failure.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: failure.retryAfterSeconds }
      : {}),
    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
    technicalDetails: formatFailureTechnicalDetails(themeTitle, failure),
  };
}

function buildSourceFailureCard(error: SourceError): FailureCardView {
  let nextStep = "核对公开 PR 链接与网络后重新发送。";
  if (error.code === "not_found" || error.code === "private_repo") {
    nextStep = "请核对 PR 链接是否正确，并确认对应仓库为公开可见仓库后重发。";
  } else if (error.code === "rate_limited") {
    nextStep = "请在设置中配置 GitHub Token（或启用本机 gh 登录态），或等待配额重置后重发。";
  } else if (error.code === "version_changed") {
    nextStep = "该 PR 在读取期间产生了新提交；直接重新发送链接即可基于最新提交审查。";
  }

  const detailLines = [`错误码：${error.code}`, `阶段：source`];
  if (error.httpStatus !== undefined) detailLines.push(`HTTP 状态：${error.httpStatus}`);
  if (error.resetAt) detailLines.push(`配额重置时间：${error.resetAt}`);
  if (error.oldHead && error.newHead) {
    detailLines.push(`版本漂移：${error.oldHead.slice(0, 7)} → ${error.newHead.slice(0, 7)}`);
  }

  return {
    title: "无法读取公开 PR",
    summary: error.message,
    nextStep,
    code: error.code,
    stage: "source",
    canResume: false,
    technicalDetails: detailLines.join("\n"),
  };
}

export class ReviewRunner {
  private readonly store: WorkspaceStateStore;
  private readonly journal: RunJournalStore;
  private readonly modelFetch?: ModelCallOptions["fetch"];
  private readonly githubFetch?: typeof globalThis.fetch;
  private readonly resolveGhToken: () => string | undefined;
  private readonly heartbeatThrottleMs: number;
  private readonly themeTimeoutMs: number;
  private readonly themeIdleTimeoutMs: number;
  private readonly maxThemeChars?: number;
  private runSeq = 0;

  constructor(deps: RunnerDependencies) {
    this.store = deps.store;
    this.journal = deps.journal;
    if (deps.modelFetch) this.modelFetch = deps.modelFetch;
    if (deps.githubFetch) this.githubFetch = deps.githubFetch;
    this.resolveGhToken = deps.resolveGhToken ?? defaultResolveGhToken;
    this.heartbeatThrottleMs = deps.heartbeatThrottleMs ?? 600;
    this.themeTimeoutMs = deps.themeTimeoutMs ?? 360_000;
    this.themeIdleTimeoutMs = deps.themeIdleTimeoutMs ?? 60_000;
    if (deps.maxThemeChars !== undefined) this.maxThemeChars = deps.maxThemeChars;
    this.store.setJournalUnavailable(this.journal.isUnavailable());
  }

  private assertModelReady(): { readonly identity: ModelRunIdentity; readonly apiKey?: string } {
    const creds = this.store.getModelCredentials();
    if (!creds.identity) {
      throw new RunnerHttpError(
        400,
        "model_unconfigured",
        "请先在右上角「模型设置」完成模型配置。",
      );
    }
    return { identity: creds.identity, ...(creds.apiKey ? { apiKey: creds.apiKey } : {}) };
  }

  private assertNotCoolingDown(endpoint: string): void {
    const cooldown = this.store.getCooldownInfo(endpoint);
    if (cooldown.remainingSeconds > 0) {
      throw new RunnerHttpError(
        429,
        "cooldown_active",
        `该接收方处于 429 限流冷却期，还需等待 ${cooldown.remainingSeconds} 秒后才能继续。`,
        {
          retryAfterSeconds: cooldown.remainingSeconds,
          ...(cooldown.untilMs !== undefined ? { cooldownUntilMs: cooldown.untilMs } : {}),
        },
      );
    }
  }

  private resolveCurrentGitHubToken(): string | undefined {
    const auth = this.store.getGitHubAuth();
    if (auth.source === "manual") return auth.manualToken;
    if (auth.source === "gh-cli") return this.resolveGhToken();
    return undefined;
  }

  /**
   * 处理聊天框提交：公开 PR 链接直接启动零拦截审查；普通文本走当前固定版本报告追问。
   */
  async handleUserMessage(
    rawText: string,
    tier: ReviewTier = "standard",
  ): Promise<
    | { readonly kind: "review"; readonly runId: string; readonly pullUrl: string }
    | { readonly kind: "follow_up"; readonly reply: string }
  > {
    const intent = parseUserIntent(rawText);
    if (intent.kind === "error") {
      throw new RunnerHttpError(400, "invalid_input", intent.message);
    }

    if (intent.kind === "review") {
      const runId = this.startPrReview(intent.pullUrl, tier, rawText.trim(), intent.focus);
      return { kind: "review", runId, pullUrl: intent.pullUrl };
    }

    const reply = await this.runFollowUp(intent.question);
    return { kind: "follow_up", reply };
  }

  /**
   * 零拦截立即启动公开 PR 审查：同步占锁并返回 runId，异步推送画像、心跳与增量报告。
   */
  startPrReview(
    pullUrl: string,
    tier: ReviewTier,
    displayUserText: string,
    focus?: string,
  ): string {
    const { identity, apiKey } = this.assertModelReady();
    this.assertNotCoolingDown(identity.endpoint);
    if (this.store.isBusy()) {
      throw new RunnerHttpError(409, "busy", "当前已有审查任务正在运行，请等待完成或先停止。");
    }

    const abortController = this.store.beginOperation();
    const runId = `run-${this.store.getNow()}-${++this.runSeq}`;
    const startedAt = this.store.getNow();

    // 发起新 PR 审查立即清空旧的续跑检查点与追问上下文，避免跨 PR 串台
    this.store.setResumeBundle(undefined);
    this.store.setFollowUpContext(undefined);
    this.store.appendMessage("user", displayUserText, runId);
    this.store.setActiveRun({
      runId,
      pullUrl,
      tier,
      ...(focus ? { focus } : {}),
      status: "fetching",
      startedAt,
      themes: [],
      githubRequestCount: 0,
      modelRequestCount: 0,
    });

    void this.executeFreshReview(
      runId,
      pullUrl,
      tier,
      focus,
      identity,
      apiKey,
      startedAt,
      abortController.signal,
    );

    return runId;
  }

  /**
   * 从中断处继续：强制校验模型配置、档位、任务 ID 与冷却状态，复用内存固定快照且 0 次 GitHub 请求。
   */
  resumePrReview(input: { readonly tier?: ReviewTier; readonly runId?: string } = {}): {
    readonly runId: string;
  } {
    const { identity, apiKey } = this.assertModelReady();
    if (this.store.isBusy()) {
      throw new RunnerHttpError(409, "busy", "当前已有审查任务正在运行。");
    }

    const bundle = this.store.getResumeBundle();
    if (!bundle) {
      throw new RunnerHttpError(
        409,
        "no_resume_checkpoint",
        "当前没有可继续的中断审查任务，请直接发送 PR 链接重新发起。",
      );
    }

    if (input.runId !== undefined && input.runId !== bundle.runId) {
      throw new RunnerHttpError(
        409,
        "stale_run_id",
        "当前工作区已切换到另一份审查任务，该旧续跑请求已失效。",
      );
    }

    if (!sameModelIdentity(identity, bundle.modelIdentity)) {
      throw new RunnerHttpError(
        409,
        "config_changed",
        "当前模型、接收方、协议或思考模式已改变，不能续跑到旧报告；请重新发送 PR 链接发起新一轮审查。",
      );
    }

    if (input.tier !== undefined && input.tier !== bundle.plan.tier) {
      throw new RunnerHttpError(
        409,
        "tier_changed",
        "审查档位与中断前不一致，不能混拼到旧报告；请重新发送 PR 链接发起新一轮审查。",
      );
    }

    this.assertNotCoolingDown(identity.endpoint);

    const abortController = this.store.beginOperation();
    const cur = this.store.getActiveRun();
    if (cur) {
      const { failureCard: _dropped, finishedAt: _droppedFin, ...rest } = cur;
      this.store.setActiveRun({ ...rest, status: "running" });
    }

    void this.runThemesLoop({
      runId: bundle.runId,
      snapshot: bundle.snapshot,
      plan: bundle.plan,
      identity,
      ...(apiKey ? { apiKey } : {}),
      ...(bundle.checkpoint.focus ? { focus: bundle.checkpoint.focus } : {}),
      resumeFrom: bundle.checkpoint,
      startedAt: bundle.startedAt,
      initialGithubRequests: bundle.githubRequestCount,
      initialModelRequests: bundle.modelRequestCount,
      signal: abortController.signal,
    });

    return { runId: bundle.runId };
  }

  stopCurrent(): { readonly stopped: boolean } {
    return { stopped: this.store.abortCurrentOperation() };
  }

  private async runFollowUp(question: string): Promise<string> {
    const { identity, apiKey } = this.assertModelReady();
    if (this.store.isBusy()) {
      throw new RunnerHttpError(409, "busy", "当前已有任务正在运行，请稍候或先停止。");
    }

    const ctx = this.store.getFollowUpContext();
    if (!ctx || !sameModelIdentity(ctx.modelIdentity, identity)) {
      throw new RunnerHttpError(
        400,
        "no_report_context",
        "当前没有可追问的固定版本审查报告（或模型配置已更改）。请先粘贴一个公开 GitHub PR 链接开始审查。",
      );
    }

    this.assertNotCoolingDown(identity.endpoint);

    const abortController = this.store.beginOperation();
    this.store.appendMessage("user", question, ctx.runId);

    try {
      const messages = buildFollowUpMessages(ctx.report, question, ctx.history);
      const response = await callOpenAiModel({
        endpoint: identity.endpoint,
        model: identity.model,
        wireApi: identity.wireApi,
        ...(apiKey ? { apiKey } : {}),
        thinkingMode: identity.thinkingMode,
        ...(identity.reasoningEffort ? { reasoningEffort: identity.reasoningEffort } : {}),
        messages,
        timeoutMs: this.themeTimeoutMs,
        idleTimeoutMs: this.themeIdleTimeoutMs,
        signal: abortController.signal,
        ...(this.modelFetch ? { fetch: this.modelFetch } : {}),
      });

      ctx.history.push(
        { role: "user", content: question },
        { role: "assistant", content: response.content },
      );
      if (ctx.history.length > 16) ctx.history.splice(0, ctx.history.length - 16);
      this.store.appendMessage("assistant", response.content, ctx.runId);
      return response.content;
    } catch (error) {
      if (error instanceof ModelClientError) {
        if (
          error.code === "rate_limited" &&
          error.retryAfterSeconds &&
          error.retryAfterSeconds > 0
        ) {
          const until = this.store.setRecipientCooldown(identity.endpoint, error.retryAfterSeconds);
          throw new RunnerHttpError(429, "rate_limited", error.message, {
            retryAfterSeconds: error.retryAfterSeconds,
            cooldownUntilMs: until,
          });
        }
        if (error.code === "cancelled") {
          throw new RunnerHttpError(499, "cancelled", "追问已取消。");
        }
        throw new RunnerHttpError(502, error.code, error.message);
      }
      throw new RunnerHttpError(500, "follow_up_failed", "追问调用失败。");
    } finally {
      this.store.endOperation();
    }
  }

  private async executeFreshReview(
    runId: string,
    pullUrl: string,
    tier: ReviewTier,
    focus: string | undefined,
    identity: ModelRunIdentity,
    apiKey: string | undefined,
    startedAt: number,
    signal: AbortSignal,
  ): Promise<void> {
    let githubRequests = 0;

    try {
      const ghToken = this.resolveCurrentGitHubToken();
      const snapshot = await fetchPublicPrSnapshot(pullUrl, {
        ...(ghToken ? { token: ghToken } : {}),
        signal,
        ...(this.githubFetch ? { fetch: this.githubFetch } : {}),
        onRequest: () => {
          githubRequests++;
          this.store.patchActiveRun((prev) => ({ ...prev, githubRequestCount: githubRequests }));
        },
        onOverview: (overview) => {
          this.store.patchActiveRun((prev) => ({
            ...prev,
            overview,
            githubRequestCount: githubRequests,
          }));
        },
      });

      const plan = buildReviewPlan(snapshot, tier, {
        ...(focus ? { focus } : {}),
        ...(this.maxThemeChars !== undefined ? { maxThemeChars: this.maxThemeChars } : {}),
      });

      this.store.patchActiveRun((prev) => ({
        ...prev,
        status: "running",
        themes: buildThemeProgressList(plan),
        githubRequestCount: githubRequests,
      }));

      await this.runThemesLoop({
        runId,
        snapshot,
        plan,
        identity,
        ...(apiKey ? { apiKey } : {}),
        ...(focus ? { focus } : {}),
        startedAt,
        initialGithubRequests: githubRequests,
        initialModelRequests: 0,
        signal,
      });
    } catch (error) {
      const finishedAt = this.store.getNow();
      if (error instanceof SourceError) {
        const status: ActiveRunStatus = error.code === "cancelled" ? "cancelled" : "failed";
        const card = buildSourceFailureCard(error);
        this.store.patchActiveRun((prev) => ({
          ...prev,
          status,
          finishedAt,
          githubRequestCount: githubRequests,
          failureCard: card,
        }));
        this.recordJournalBestEffort({
          runId,
          startedAt,
          finishedAt,
          prNumber: parsePublicPrUrl(pullUrl)?.number ?? 0,
          prTitle: this.store.getActiveRun()?.overview?.title ?? pullUrl,
          pullUrl,
          shortRange: this.store.getActiveRun()?.overview
            ? `${this.store.getActiveRun()?.overview?.baseSha.slice(0, 7)} → ${this.store.getActiveRun()?.overview?.headSha.slice(0, 7)}`
            : "—",
          tier,
          identity,
          badge: status === "cancelled" ? "cancelled" : "failed",
          totalChangedPaths: this.store.getActiveRun()?.overview?.fileCounts.total ?? 0,
          collectedPaths: 0,
          reviewedPaths: 0,
          issueCount: 0,
          githubRequestCount: githubRequests,
          modelRequestCount: 0,
          failure: {
            code: error.code,
            stage: "source",
            ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
          },
        });
      } else {
        const message = error instanceof Error ? error.message : "审查初始化失败。";
        this.store.patchActiveRun((prev) => ({
          ...prev,
          status: "failed",
          finishedAt,
          failureCard: {
            title: "审查未能启动",
            summary: message,
            nextStep: "请调整配置或输入后重试。",
            code: "init_failed",
            stage: "plan",
            canResume: false,
            technicalDetails: `阶段：plan\n原因：${message}`,
          },
        }));
      }
      this.store.endOperation();
    }
  }

  private async runThemesLoop(params: {
    readonly runId: string;
    readonly snapshot: PrSnapshot;
    readonly plan: ReviewPlan;
    readonly identity: ModelRunIdentity;
    readonly apiKey?: string;
    readonly focus?: string;
    readonly resumeFrom?: import("@judge/core").ReviewCheckpoint;
    readonly startedAt: number;
    readonly initialGithubRequests: number;
    readonly initialModelRequests: number;
    readonly signal: AbortSignal;
  }): Promise<void> {
    let modelRequests = params.initialModelRequests;
    let lastHeartbeatPush = 0;

    const baseFetch = this.modelFetch ?? globalThis.fetch;
    const cooldownGuardedFetch: typeof globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const cooldown = this.store.getCooldownInfo(params.identity.endpoint);
        if (cooldown.remainingSeconds > 0) {
          throw new ModelClientError(
            "rate_limited",
            "connect",
            `该接收方处于 429 限流冷却期，还需等待 ${cooldown.remainingSeconds} 秒后才能继续。`,
            { httpStatus: 429, retryAfterSeconds: cooldown.remainingSeconds },
          );
        }
        return baseFetch(input, init);
      },
      { preconnect: baseFetch.preconnect },
    );

    try {
      const execResult = await executeReviewPlan({
        snapshot: params.snapshot,
        plan: params.plan,
        endpoint: params.identity.endpoint,
        model: params.identity.model,
        wireApi: params.identity.wireApi,
        ...(params.apiKey ? { apiKey: params.apiKey } : {}),
        thinkingMode: params.identity.thinkingMode,
        ...(params.identity.reasoningEffort
          ? { reasoningEffort: params.identity.reasoningEffort }
          : {}),
        ...(params.focus ? { focus: params.focus } : {}),
        ...(params.resumeFrom ? { resumeFrom: params.resumeFrom } : {}),
        timeoutMs: this.themeTimeoutMs,
        idleTimeoutMs: this.themeIdleTimeoutMs,
        signal: params.signal,
        fetch: cooldownGuardedFetch,
        onThemeStart: (theme) => {
          modelRequests++;
          lastHeartbeatPush = 0;
          this.store.patchActiveRun((prev) => ({
            ...prev,
            status: "running",
            currentThemeId: theme.id,
            modelRequestCount: modelRequests,
            themes: prev.themes.map((t) => {
              if (t.id !== theme.id) return t;
              const { failureMessage: _dropped, ...rest } = t;
              return { ...rest, status: "running" };
            }),
            heartbeat: {
              themeId: theme.id,
              phase: "connecting",
              bytesReceived: 0,
              sseEventCount: 0,
              publicTextChars: 0,
              lastEventAt: this.store.getNow(),
            },
          }));
        },
        onThemeHeartbeat: (themeId, hb: ModelStreamHeartbeat) => {
          const now = this.store.getNow();
          const prevHb = this.store.getActiveRun()?.heartbeat;
          const phase: "connecting" | "thinking" | "generating" =
            hb.publicTextChars > 0 ? "generating" : "thinking";
          const phaseChanged = prevHb?.phase !== phase;
          const mustPush =
            hb.kind === "headers" ||
            phaseChanged ||
            now - lastHeartbeatPush >= this.heartbeatThrottleMs;

          if (!mustPush) return;
          lastHeartbeatPush = now;
          this.store.patchActiveRun((prev) => ({
            ...prev,
            heartbeat: {
              themeId,
              phase,
              ...(hb.httpStatus !== undefined
                ? { httpStatus: hb.httpStatus }
                : prev.heartbeat?.httpStatus !== undefined
                  ? { httpStatus: prev.heartbeat.httpStatus }
                  : {}),
              ...(hb.format !== undefined
                ? { format: hb.format }
                : prev.heartbeat?.format !== undefined
                  ? { format: prev.heartbeat.format }
                  : {}),
              bytesReceived: hb.bytesReceived,
              sseEventCount: hb.sseEventCount,
              publicTextChars: hb.publicTextChars,
              lastEventAt: now,
            },
          }));
        },
        onThemeComplete: (outcome, incrementalReport: DeveloperReport) => {
          const markdown = formatDeveloperReportMarkdown(incrementalReport);
          this.store.patchActiveRun((prev) => ({
            ...prev,
            themes: prev.themes.map((t) =>
              t.id === outcome.themeId
                ? {
                    ...t,
                    status: outcome.status,
                    issueCount: outcome.issues.length,
                    ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
                    ...(outcome.failure ? { failureMessage: outcome.failure.message } : {}),
                  }
                : t,
            ),
            report: incrementalReport,
            reportMarkdown: markdown,
          }));
        },
      });

      const finishedAt = this.store.getNow();
      const report = execResult.report;
      const reportMarkdown = formatDeveloperReportMarkdown(report);
      const hasIncompleteThemes = execResult.outcomes.some((o) => o.status !== "completed");
      const hasCompletedThemes = execResult.outcomes.some((o) => o.status === "completed");

      let cooldownUntilMs: number | undefined;
      if (
        execResult.lastFailure?.failure.code === "rate_limited" &&
        execResult.lastFailure.failure.retryAfterSeconds &&
        execResult.lastFailure.failure.retryAfterSeconds > 0
      ) {
        cooldownUntilMs = this.store.setRecipientCooldown(
          params.identity.endpoint,
          execResult.lastFailure.failure.retryAfterSeconds,
        );
      }

      const finalStatus: ActiveRunStatus =
        execResult.stoppedReason === "completed"
          ? "completed"
          : hasCompletedThemes
            ? "partial"
            : execResult.stoppedReason === "cancelled"
              ? "cancelled"
              : "failed";

      const currentIdentity = this.store.getModelCredentials().identity;
      const identityStillCurrent =
        currentIdentity !== undefined && sameModelIdentity(currentIdentity, params.identity);

      const canResume =
        identityStillCurrent &&
        hasIncompleteThemes &&
        execResult.lastFailure?.failure.code !== "auth_failed";
      const rawFailureCard = execResult.lastFailure
        ? buildFailureCard(
            execResult.lastFailure.themeTitle,
            execResult.lastFailure.failure,
            canResume,
            cooldownUntilMs,
          )
        : execResult.stoppedReason === "cancelled"
          ? {
              title: "审查已停止",
              summary: hasCompletedThemes
                ? "已停止后续主题，先前已完成主题的发现完整保留在下方。"
                : "审查在首组主题完成前已停止。",
              nextStep: canResume
                ? "点击「从中断处继续」即可只补跑剩余主题，不重拉 GitHub。"
                : "模型或审查配置已在运行期间变更，请重新发送 PR 链接发起新一轮审查。",
              code: "cancelled",
              stage: "stream",
              canResume,
              technicalDetails: "原因：用户手动停止（cancelled）",
            }
          : undefined;
      const failureCard =
        rawFailureCard && !identityStillCurrent && hasIncompleteThemes
          ? {
              ...rawFailureCard,
              canResume: false,
              nextStep: "模型或审查配置已在运行期间变更，请重新发送 PR 链接发起新一轮审查。",
            }
          : rawFailureCard;

      if (canResume) {
        this.store.setResumeBundle({
          runId: params.runId,
          snapshot: params.snapshot,
          plan: params.plan,
          checkpoint: execResult.checkpoint,
          modelIdentity: params.identity,
          githubRequestCount: params.initialGithubRequests,
          modelRequestCount: modelRequests,
          startedAt: params.startedAt,
        });
      } else {
        this.store.setResumeBundle(undefined);
      }

      if (hasCompletedThemes && identityStillCurrent) {
        this.store.setFollowUpContext({
          runId: params.runId,
          report,
          modelIdentity: params.identity,
          history: [],
        });
      }

      const prevRun = this.store.getActiveRun();
      if (prevRun) {
        const { currentThemeId: _c, heartbeat: _h, failureCard: _f, ...base } = prevRun;
        this.store.setActiveRun({
          ...base,
          status: finalStatus,
          finishedAt,
          modelRequestCount: modelRequests,
          report,
          reportMarkdown,
          ...(failureCard ? { failureCard } : {}),
        });
      }

      this.recordJournalBestEffort({
        runId: params.runId,
        startedAt: params.startedAt,
        finishedAt,
        prNumber: params.snapshot.number,
        prTitle: params.snapshot.title,
        pullUrl: params.snapshot.pullUrl,
        shortRange: `${params.snapshot.baseSha.slice(0, 7)} → ${params.snapshot.headSha.slice(0, 7)}`,
        tier: params.plan.tier,
        identity: params.identity,
        badge: report.badge,
        totalChangedPaths: report.scope.totalChangedPaths,
        collectedPaths: report.scope.collectedPaths,
        reviewedPaths: report.scope.reviewedPaths,
        issueCount: report.issues.length,
        githubRequestCount: params.initialGithubRequests,
        modelRequestCount: modelRequests,
        ...(execResult.lastFailure
          ? { failure: toSanitizedFailure(execResult.lastFailure.failure) }
          : {}),
      });
    } finally {
      this.store.endOperation();
    }
  }

  private recordJournalBestEffort(input: {
    readonly runId: string;
    readonly startedAt: number;
    readonly finishedAt: number;
    readonly prNumber: number;
    readonly prTitle: string;
    readonly pullUrl: string;
    readonly shortRange: string;
    readonly tier: ReviewTier;
    readonly identity: ModelRunIdentity;
    readonly badge: DeveloperReport["badge"];
    readonly totalChangedPaths: number;
    readonly collectedPaths: number;
    readonly reviewedPaths: number;
    readonly issueCount: number;
    readonly githubRequestCount: number;
    readonly modelRequestCount: number;
    readonly failure?: import("./diagnostics.js").SanitizedRunRecord["failure"];
  }): void {
    this.journal.recordRun({
      runId: input.runId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: Math.max(0, input.finishedAt - input.startedAt),
      prNumber: input.prNumber,
      prTitle: input.prTitle,
      pullUrl: input.pullUrl,
      shortRange: input.shortRange,
      tier: input.tier,
      model: input.identity.model,
      wireApi: input.identity.wireApi,
      thinkingMode: input.identity.thinkingMode,
      endpoint: input.identity.endpoint,
      badge: input.badge,
      totalChangedPaths: input.totalChangedPaths,
      collectedPaths: input.collectedPaths,
      reviewedPaths: input.reviewedPaths,
      issueCount: input.issueCount,
      githubRequestCount: input.githubRequestCount,
      modelRequestCount: input.modelRequestCount,
      ...(input.failure ? { failure: input.failure } : {}),
    });
    this.store.setJournalUnavailable(this.journal.isUnavailable());
  }
}
