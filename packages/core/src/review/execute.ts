import {
  callOpenAiModel,
  type ModelCallOptions,
  ModelClientError,
  type ModelReasoningEffort,
  type ModelStreamHeartbeat,
  type ModelThinkingMode,
  type ModelWireApi,
} from "../model/client.js";
import type { DeveloperReport, PrSnapshot, ReviewTier } from "../types.js";
import { buildThemeReviewMessages } from "./prompt.js";
import { buildDeveloperReport, type ThemeFailureInfo, type ThemeOutcome } from "./report.js";
import type { PlannedTheme, ReviewPlan } from "./themes.js";
import { verifyThemeOutput } from "./verify.js";

/**
 * 绑定固定 PR 快照、档位、主题计划指纹与用户关注点的断点续跑检查点。
 * 任一维度不匹配时必须拒绝复用，防止把旧版本/旧计划的结果错误挂到新 PR 报告上。
 */
export interface ReviewCheckpoint {
  readonly snapshotKey: string;
  readonly tier: ReviewTier;
  readonly planFingerprint: string;
  readonly focus: string;
  readonly outcomes: readonly ThemeOutcome[];
}

export interface ExecuteReviewOptions {
  readonly snapshot: PrSnapshot;
  readonly plan: ReviewPlan;
  readonly endpoint: string;
  readonly model: string;
  readonly wireApi?: ModelWireApi;
  readonly apiKey?: string;
  readonly thinkingMode?: ModelThinkingMode;
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly focus?: string;
  readonly temperature?: number;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: ModelCallOptions["fetch"];
  /** 断点续跑时传入绑定身份的检查点；不匹配则抛出错误拒绝静默复用 */
  readonly resumeFrom?: ReviewCheckpoint;
  readonly onThemeStart?: (theme: PlannedTheme, index: number, total: number) => void;
  readonly onThemeHeartbeat?: (themeId: string, heartbeat: ModelStreamHeartbeat) => void;
  readonly onThemeComplete?: (outcome: ThemeOutcome, incrementalReport: DeveloperReport) => void;
}

export interface ReviewExecutionResult {
  readonly outcomes: readonly ThemeOutcome[];
  readonly checkpoint: ReviewCheckpoint;
  readonly report: DeveloperReport;
  readonly stoppedReason?: "completed" | "rate_limited" | "failed" | "cancelled";
  readonly lastFailure?: {
    readonly themeId: string;
    readonly themeTitle: string;
    readonly failure: ThemeFailureInfo;
  };
  readonly modelCalls: number;
}

export function buildSnapshotIdentityKey(snapshot: PrSnapshot): string {
  return `${snapshot.owner}/${snapshot.repo}#${snapshot.number}@${snapshot.baseSha}:${snapshot.mergeBaseSha}:${snapshot.headSha}`;
}

/**
 * 跳过准备模型，按主题顺序有界执行正式审查。
 * 规则：
 * - 同一时间严格只发 1 个模型请求，绝不并发冲击限流额度；
 * - 每次完成并通过硬校验后立即回调增量四层报告；
 * - 遇到 429 限流、断流、取消或校验失败立即停下并保留全部已完成主题，绝不自动重试；
 * - 续跑时强制核对 snapshotKey、tier、planFingerprint 与 focus 一致，绝不跨版本误复用。
 */
export async function executeReviewPlan(
  options: ExecuteReviewOptions,
): Promise<ReviewExecutionResult> {
  const snapshotKey = buildSnapshotIdentityKey(options.snapshot);
  const effectiveFocus = (options.focus ?? options.resumeFrom?.focus ?? "").trim();

  if (options.resumeFrom) {
    if (
      options.resumeFrom.snapshotKey !== snapshotKey ||
      options.resumeFrom.tier !== options.plan.tier ||
      options.resumeFrom.planFingerprint !== options.plan.planFingerprint
    ) {
      throw new Error(
        "续跑检查点与当前固定 PR 快照、档位或主题计划不匹配，已拒绝复用旧结果，请重新发起新一轮审查。",
      );
    }
    if (options.focus !== undefined && options.focus.trim() !== options.resumeFrom.focus) {
      throw new Error("续跑关注点（focus）与原审查任务不一致，已拒绝混拼，请重新发起新一轮审查。");
    }
  }

  const outcomeMap = new Map<string, ThemeOutcome>();
  for (const existing of options.resumeFrom?.outcomes ?? []) {
    if (existing.status === "completed") {
      outcomeMap.set(existing.themeId, existing);
    }
  }

  for (const theme of options.plan.themes) {
    if (!outcomeMap.has(theme.id)) {
      outcomeMap.set(theme.id, {
        themeId: theme.id,
        status: "pending",
        issues: [],
        authorDecisions: [],
      });
    }
  }

  const orderedOutcomes = (): ThemeOutcome[] =>
    options.plan.themes.map(
      (t) =>
        outcomeMap.get(t.id) ?? {
          themeId: t.id,
          status: "pending",
          issues: [],
          authorDecisions: [],
        },
    );

  let modelCalls = 0;
  let stoppedReason: ReviewExecutionResult["stoppedReason"] = "completed";
  let lastFailure: ReviewExecutionResult["lastFailure"];

  for (let i = 0; i < options.plan.themes.length; i++) {
    const theme = options.plan.themes[i];
    if (!theme) continue;
    const current = outcomeMap.get(theme.id);
    if (current?.status === "completed") continue;

    if (options.signal?.aborted) {
      outcomeMap.set(theme.id, {
        themeId: theme.id,
        status: "cancelled",
        issues: [],
        authorDecisions: [],
      });
      stoppedReason = "cancelled";
      break;
    }

    options.onThemeStart?.(theme, i, options.plan.themes.length);
    const messages = buildThemeReviewMessages(options.snapshot, theme, {
      ...(effectiveFocus ? { focus: effectiveFocus } : {}),
    });

    const startedAt = Date.now();
    modelCalls++;

    try {
      const response = await callOpenAiModel({
        endpoint: options.endpoint,
        model: options.model,
        ...(options.wireApi ? { wireApi: options.wireApi } : {}),
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.thinkingMode ? { thinkingMode: options.thinkingMode } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        messages,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        onHeartbeat: (hb) => options.onThemeHeartbeat?.(theme.id, hb),
      });

      // 若在响应收尾心跳期间用户触发了取消，绝不提交尚未落定的主题结果
      if (options.signal?.aborted) {
        const cancelledOutcome: ThemeOutcome = {
          themeId: theme.id,
          status: "cancelled",
          issues: [],
          authorDecisions: [],
          durationMs: response.durationMs,
        };
        outcomeMap.set(theme.id, cancelledOutcome);
        stoppedReason = "cancelled";
        const report = buildDeveloperReport(options.snapshot, options.plan, orderedOutcomes());
        options.onThemeComplete?.(cancelledOutcome, report);
        break;
      }

      const verified = verifyThemeOutput(
        response.content,
        response.finishReason,
        theme,
        options.snapshot,
      );

      if (!verified.ok) {
        const failure: ThemeFailureInfo = {
          kind: "verify",
          code: verified.code,
          stage: "verify",
          message:
            verified.code === "invalid_evidence"
              ? "模型回复引用了未在本主题展示的文件或越界行号，已拒绝写入报告。"
              : verified.code === "truncated_output"
                ? "模型输出达到长度上限被截断，无法作为完整结果采纳。"
                : "模型回复格式未通过结构校验，本主题未计入已审。",
          httpStatus: response.httpStatus,
          ...(response.requestId ? { requestId: response.requestId } : {}),
          sanitizedReasons: verified.sanitizedReasons,
        };
        const failedOutcome: ThemeOutcome = {
          themeId: theme.id,
          status: "failed",
          issues: [],
          authorDecisions: [],
          failure,
          durationMs: response.durationMs,
          ...(response.requestId ? { requestId: response.requestId } : {}),
        };
        outcomeMap.set(theme.id, failedOutcome);
        lastFailure = { themeId: theme.id, themeTitle: theme.title, failure };
        stoppedReason = "failed";
        const report = buildDeveloperReport(options.snapshot, options.plan, orderedOutcomes());
        options.onThemeComplete?.(failedOutcome, report);
        break;
      }

      const completedOutcome: ThemeOutcome = {
        themeId: theme.id,
        status: "completed",
        summary: verified.summary,
        issues: verified.issues,
        authorDecisions: verified.authorDecisions,
        durationMs: response.durationMs,
        ...(response.requestId ? { requestId: response.requestId } : {}),
      };
      outcomeMap.set(theme.id, completedOutcome);
      const incrementalReport = buildDeveloperReport(
        options.snapshot,
        options.plan,
        orderedOutcomes(),
      );
      options.onThemeComplete?.(completedOutcome, incrementalReport);
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (error instanceof ModelClientError && error.code === "cancelled") {
        const cancelledOutcome: ThemeOutcome = {
          themeId: theme.id,
          status: "cancelled",
          issues: [],
          authorDecisions: [],
          durationMs,
        };
        outcomeMap.set(theme.id, cancelledOutcome);
        stoppedReason = "cancelled";
        const report = buildDeveloperReport(options.snapshot, options.plan, orderedOutcomes());
        options.onThemeComplete?.(cancelledOutcome, report);
        break;
      }

      const failure: ThemeFailureInfo =
        error instanceof ModelClientError
          ? {
              kind: "model",
              code: error.code,
              stage: error.stage,
              message: error.message,
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
              ...(error.retryAfterSeconds !== undefined
                ? { retryAfterSeconds: error.retryAfterSeconds }
                : {}),
              ...(error.upstreamCode ? { upstreamCode: error.upstreamCode } : {}),
              ...(error.requestId ? { requestId: error.requestId } : {}),
            }
          : {
              kind: "model",
              code: "network_error",
              stage: "connect",
              message: "调用模型服务时出现未知错误。",
            };

      const failedOutcome: ThemeOutcome = {
        themeId: theme.id,
        status: "failed",
        issues: [],
        authorDecisions: [],
        failure,
        durationMs,
        ...(failure.requestId ? { requestId: failure.requestId } : {}),
      };
      outcomeMap.set(theme.id, failedOutcome);
      lastFailure = { themeId: theme.id, themeTitle: theme.title, failure };
      stoppedReason = failure.code === "rate_limited" ? "rate_limited" : "failed";
      const report = buildDeveloperReport(options.snapshot, options.plan, orderedOutcomes());
      options.onThemeComplete?.(failedOutcome, report);
      break;
    }
  }

  const finalOutcomes = orderedOutcomes();
  const report = buildDeveloperReport(options.snapshot, options.plan, finalOutcomes);
  const checkpoint: ReviewCheckpoint = {
    snapshotKey,
    tier: options.plan.tier,
    planFingerprint: options.plan.planFingerprint,
    focus: effectiveFocus,
    outcomes: finalOutcomes,
  };
  return {
    outcomes: finalOutcomes,
    checkpoint,
    report,
    stoppedReason,
    ...(lastFailure ? { lastFailure } : {}),
    modelCalls,
  };
}
