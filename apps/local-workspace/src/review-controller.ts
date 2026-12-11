import { randomUUID } from "node:crypto";
import { type EvaluateCodeResult, generateCodeSuggestions } from "@lorelum/judge";
import {
  type CodeEvaluationReport,
  type CodeSuggestionReport,
  codeEvaluationReportIdentity,
  type Identity,
  projectVisibleCodeSource,
} from "@lorelum/judge-protocol";
import { newProgress } from "./chat-controller.js";
import type { ConfiguredSelection, Emit, ResetReason } from "./controller-context.js";
import {
  type FrozenFormalInput,
  frozenFormalInput,
  type ReviewMode,
  retryFormalEvaluation,
  reviewMethod,
} from "./formal-retry.js";
import {
  changeCoverage,
  concreteMaterialGaps,
  failedRequestScope,
} from "./reading-material-gaps.js";
import { assessedObservations } from "./reading-observations.js";
import { ReviewActivity } from "./review-activity.js";
import { parsePullRequestUrl } from "./review-input.js";
import { type ReviewModelIssue, reviewModelPorts } from "./review-model-dispatch.js";
import { finishOperation } from "./review-operations.js";
import { restoreFormalEvaluation } from "./review-restore.js";
import { ReviewSourceObserver } from "./review-source-observer.js";
import type { ReviewTrace } from "./review-trace.js";
import { hasEvaluationMismatch, rejectedEvaluation } from "./review-validity.js";
import type { TaskRun } from "./task-stop.js";
import type { ActionPayloads, WorkspaceCommand } from "./workspace-actions.js";
import {
  type AnalysisResult,
  type ReviewTurn,
  WorkspaceRejection,
  type WorkspaceState,
} from "./workspace-contract.js";

type ReviewCommand = Extract<
  WorkspaceCommand,
  { action: `evaluation.${string}` | `suggestions.${string}` | "review.cancel" }
>;
type Target = ActionPayloads["evaluation.start"]["target"];

interface ReviewDependencies {
  emit: Emit;
  configuredSelection(id: string): ConfiguredSelection;
  turnId(id?: string): string;
  backgroundBusy(): boolean;
  replacePlan(): void;
  refuseSecrets(value: unknown): void;
  githubToken: string | undefined;
  writeReviewTrace?: ((trace: ReviewTrace) => void) | undefined;
  track(work: Promise<void>): void;
}

type ReviewPhase = {
  readonly run: TaskRun;
  readonly controller: AbortController;
  readonly turn: ReviewTurn;
  readonly activity: ReviewActivity;
  readonly kind: ReviewTurn["kind"];
  readonly actionId: string;
  readonly suggestionsActionId?: string;
  modelIssue?: ReviewModelIssue;
};

function runningSuggestions(): AnalysisResult<CodeSuggestionReport> {
  return { status: "running", report: null, text: null, issues: null };
}

function skippedSuggestions(cancelled: boolean): AnalysisResult<CodeSuggestionReport> {
  return {
    status: cancelled ? "cancelled" : "failed",
    report: null,
    text: null,
    issues: [
      {
        code: cancelled ? "evaluation_cancelled" : "evaluation_unusable",
        message: cancelled ? "评价已取消，未生成建议。" : "未获得可用的评价结果，未生成建议。",
      },
    ],
  };
}

/** Collect full Judge results. A provider error adds a safe diagnostic to partial or failed reports. */
async function settle<T extends CodeEvaluationReport | CodeSuggestionReport>(
  phase: ReviewPhase,
  work: () => Promise<
    Extract<EvaluateCodeResult, { ok: false }> | { ok: true; value: T; text: string }
  >,
): Promise<AnalysisResult<T>> {
  let state: AnalysisResult<T>;
  try {
    const result = await work();
    state = result.ok
      ? { status: result.value.status, report: result.value, text: result.text, issues: null }
      : { status: "failed", report: null, text: null, issues: result.issues };
  } catch {
    state = {
      status: "failed",
      report: null,
      text: null,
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
  phase.activity.assess(state);
  if (phase.modelIssue && (state.status === "failed" || state.status === "partial"))
    state.issues = [...(state.issues ?? []), phase.modelIssue];
  return state;
}

export class ReviewController {
  readonly #turns: ReviewTurn[] = [];
  #evaluationTurn: ReviewTurn | undefined;
  #active: ReviewPhase | undefined;
  // Late evaluation facts can be retained across cancellation, up to a model change or close.
  #modelEpoch = 0;
  readonly #source: ReviewSourceObserver;
  readonly #retries = new WeakMap<ReviewTurn, { selectionId: string; frozen: FrozenFormalInput }>();

  constructor(private readonly deps: ReviewDependencies) {
    this.#source = new ReviewSourceObserver((value) => deps.refuseSecrets(value), deps.githubToken);
  }

  seedPublicPullSource(input: { report: unknown; reportIdentity: string }): void {
    this.#source.seedPublicPullSource(input);
  }

  restoreFailedEvaluation(
    input: {
      report: unknown;
      reportIdentity: string;
      turnId: string;
      userText?: string;
      progress?: unknown;
    },
    selected: ConfiguredSelection,
  ): void {
    if (this.#turns.length)
      throw new WorkspaceRejection("Restore requires a fresh configured session");
    const id = this.deps.turnId(input.turnId);
    const { turn, frozen } = restoreFormalEvaluation(input, id, selected, (value) =>
      this.deps.refuseSecrets(value),
    );
    this.#turns.push(turn);
    this.#evaluationTurn = turn;
    this.#retries.set(turn, { selectionId: selected.selectionId, frozen });
    this.deps.emit("model", "result", "failed", id);
  }

  get run(): TaskRun | null {
    return this.#active?.run ?? null;
  }

  hasTurn(id: string): boolean {
    return this.#turns.some((turn) => turn.id === id);
  }

  get selectedEvaluation(): { identity: Identity; report: CodeEvaluationReport } | null {
    const evaluation = this.#evaluationTurn?.evaluation;
    return evaluation?.report &&
      evaluation.identity &&
      !hasEvaluationMismatch(evaluation.report, evaluation.issues)
      ? { identity: evaluation.identity, report: evaluation.report }
      : null;
  }

  get selectedSuggestions(): CodeSuggestionReport | null {
    const advice = this.#turns.at(-1)?.suggestions;
    return advice?.report &&
      (advice.status === "completed" || advice.status === "partial") &&
      advice.report.evaluationIdentity === this.#evaluationTurn?.evaluation?.identity
      ? advice.report
      : null;
  }

  view(): Pick<WorkspaceState, "evaluation" | "reviewTurns"> {
    const evaluation = this.#evaluationTurn?.evaluation;
    return {
      evaluation: evaluation
        ? {
            status: evaluation.status,
            identity: evaluation.identity,
            reportId: evaluation.report?.id ?? null,
            sourceIdentity: evaluation.report?.sourceIdentity ?? null,
          }
        : null,
      reviewTurns: this.#turns,
    };
  }

  reset(reason: ResetReason): void {
    if (reason === "modelChanged" || reason === "closed") {
      this.#modelEpoch++;
      for (const turn of this.#turns) {
        if (this.#retries.delete(turn)) turn.canRetryFormal = false;
      }
    }
    if (reason === "pullRequestPlan") this.#evaluationTurn = undefined;
    this.#cancel();
  }

  execute(command: ReviewCommand): void {
    const { action, payload } = command;
    switch (action) {
      case "evaluation.retry": {
        const original = this.#turns.find((turn) => turn.id === payload.turnId);
        const binding = original && this.#retries.get(original);
        const report = original?.evaluation?.report;
        if (!original || !binding || !report)
          throw new WorkspaceRejection("Formal evaluation retry is unavailable");
        const selected = this.deps.configuredSelection(binding.selectionId);
        const phase = this.#start(
          "evaluation",
          this.deps.turnId(),
          "重试正式评价（使用原来源版本和证据）",
          original.reviewMode,
          undefined,
          original.id,
          original.savedPullHead,
        );
        this.deps.track(
          this.#evaluate(phase, selected, () =>
            retryFormalEvaluation(report, binding.frozen, this.#ports(phase, selected)),
          ),
        );
        return;
      }
      case "evaluation.start": {
        const selected = this.deps.configuredSelection(payload.selectionId);
        const raw = payload.target;
        this.deps.refuseSecrets([raw, payload.request]);
        let target: Target = raw;
        if (typeof raw === "string") {
          const pull = parsePullRequestUrl(raw);
          if (!pull)
            throw new WorkspaceRejection(
              "Target must be a GitHub pull request URL or code snippet",
            );
          target = pull.url;
          if (target !== raw) this.deps.refuseSecrets(target);
        }
        const userText = payload.userText ?? (typeof raw === "string" ? raw : raw.text);
        const id = this.deps.turnId(payload.turnId);
        const mode = payload.reviewMode ?? "standard";
        if (mode === "fast" && !selected.fastReviewModel)
          throw new WorkspaceRejection("Fast review is unavailable for the selected model");
        const phase = this.#start(
          "evaluation",
          id,
          userText,
          mode,
          payload.includeSuggestions ? randomUUID() : undefined,
        );
        this.deps.track(
          this.#evaluate(phase, selected, () =>
            this.#source.evaluate(
              { target, ...(payload.request === undefined ? {} : { request: payload.request }) },
              this.#ports(phase, selected),
              phase.turn,
              phase.activity,
            ),
          ),
        );
        return;
      }
      case "suggestions.start": {
        const selected = this.deps.configuredSelection(payload.selectionId);
        const evaluation = this.selectedEvaluation;
        if (!evaluation)
          throw new WorkspaceRejection("A usable evaluation is required for suggestions");
        if (payload.evaluationIdentity !== evaluation.identity)
          throw new WorkspaceRejection("Evaluation identity does not match the current report");
        const phase = this.#start(
          "suggestions",
          this.deps.turnId(payload.turnId),
          payload.userText ?? "生成修改建议",
          "standard",
          undefined,
          undefined,
          this.#evaluationTurn?.savedPullHead,
        );
        this.deps.track(this.#suggest(phase, selected, evaluation.report));
        return;
      }
      case "evaluation.cancel":
      case "suggestions.cancel":
      case "review.cancel": {
        const phase = this.#active;
        if (
          !phase ||
          phase.run.identity !== payload.identity ||
          (action !== "review.cancel" && action !== `${phase.kind}.cancel`)
        )
          throw new WorkspaceRejection("No matching review to cancel");
        this.#cancel();
        return;
      }
      default:
        action satisfies never;
    }
  }

  #start(
    kind: ReviewTurn["kind"],
    id: string,
    userText: string,
    reviewMode: ReviewMode,
    suggestionsActionId?: string,
    retryOf?: string,
    savedPullHead?: string,
  ): ReviewPhase {
    if (this.#active || this.deps.backgroundBusy())
      throw new WorkspaceRejection("Another background operation is running");
    const epoch = this.#modelEpoch;
    this.deps.replacePlan();
    // Revoking the previous plan can notify subscribers synchronously.
    if (this.#modelEpoch !== epoch) throw new WorkspaceRejection("Review cancelled");
    const progress = newProgress();
    const activity = new ReviewActivity(
      retryOf ? "formal" : kind === "evaluation" ? "source" : "suggestions",
      progress.startedAt,
      this.deps.refuseSecrets,
      this.deps.writeReviewTrace,
    );
    const turn: ReviewTurn = {
      id,
      userText,
      kind,
      progress,
      reviewMode,
      trace: activity.trace,
      canRetryFormal: false,
      ...(retryOf ? { retryOf } : {}),
      ...(savedPullHead ? { savedPullHead } : {}),
      evaluation:
        kind === "evaluation"
          ? { status: "running", identity: null, report: null, text: null, issues: null }
          : null,
      suggestions: kind === "suggestions" ? runningSuggestions() : null,
    };
    const phase: ReviewPhase = {
      run: { identity: randomUUID(), requestId: id },
      controller: new AbortController(),
      activity,
      turn,
      kind,
      actionId: id,
      ...(suggestionsActionId === undefined ? {} : { suggestionsActionId }),
    };
    this.#active = phase;
    if (kind === "evaluation") this.#evaluationTurn = turn;
    if (this.#turns.length === 40) this.#turns.shift();
    this.#turns.push(turn);
    activity.checkpoint();
    this.deps.emit("model", "started", "started", phase.actionId);
    return phase;
  }

  #cancel(): void {
    const phase = this.#active;
    if (!phase) return;
    this.#active = undefined;
    const { turn } = phase;
    phase.controller.abort();
    turn.progress.endedAt = Date.now();
    phase.activity.cancel();
    for (const operation of turn.progress.operations) finishOperation(operation, "cancelled");
    turn[phase.kind]!.status = "cancelled";
    if (phase.suggestionsActionId) turn.suggestions = skippedSuggestions(true);
    this.deps.emit("model", "result", "cancelled", phase.actionId);
    if (phase.suggestionsActionId)
      this.deps.emit("model", "result", "cancelled", phase.suggestionsActionId);
  }

  #ports(phase: ReviewPhase, selected: ConfiguredSelection) {
    return reviewModelPorts(selected, {
      kind: phase.kind,
      reviewMode: phase.turn.reviewMode,
      progress: phase.turn.progress,
      activity: phase.activity,
      signal: phase.controller.signal,
      isActive: () => this.#active === phase,
      onIssue: (issue) => {
        phase.modelIssue = issue;
      },
    });
  }

  #emitResult(state: AnalysisResult, actionId: string): void {
    this.deps.emit(
      "model",
      "result",
      state.status === "failed" || state.status === "cancelled" ? state.status : "completed",
      actionId,
    );
  }

  async #suggest(
    phase: ReviewPhase,
    selected: ConfiguredSelection,
    evaluation: CodeEvaluationReport,
  ): Promise<void> {
    if (this.#active !== phase) return;
    const state = await settle(phase, () =>
      generateCodeSuggestions({ evaluation }, this.#ports(phase, selected)),
    );
    if (this.#active !== phase) return;
    phase.turn.suggestions = state;
    phase.turn.progress.endedAt = Date.now();
    this.#active = undefined;
    phase.activity.finish(
      state.status === "completed" && phase.turn.evaluation?.status === "partial"
        ? "partial"
        : state.status,
    );
    this.#emitResult(state, phase.actionId);
  }

  async #evaluate(
    phase: ReviewPhase,
    selected: ConfiguredSelection,
    work: () => Promise<EvaluateCodeResult>,
  ): Promise<void> {
    if (this.#active !== phase) return;
    const epoch = this.#modelEpoch;
    let state = await settle(phase, work);
    const failedScope = state.report && failedRequestScope(state.report, projectVisibleCodeSource);
    const coverage =
      failedScope?.coverage ??
      (state.report && changeCoverage(state.report, projectVisibleCodeSource));
    const rejected = rejectedEvaluation(state);
    if (rejected) {
      const report = state.report;
      const observations = report && assessedObservations(report);
      state =
        observations && report
          ? {
              ...rejected,
              ...observations,
              materialGaps: concreteMaterialGaps(report, projectVisibleCodeSource),
            }
          : rejected;
    } else if (
      state.report?.result &&
      (state.status === "completed" || state.status === "partial")
    ) {
      state.bodyFormat = state.report.source.comparisons.length
        ? "action-brief"
        : "model-paragraphs";
    }
    if (failedScope) state.materialGaps = failedScope.materialGaps;
    if (coverage) state.changeCoverage = coverage;
    if (epoch !== this.#modelEpoch) return;
    const { turn } = phase;
    if (phase.controller.signal.aborted) {
      // Retain the settled evidence on the original cancelled turn. Its identity stays null.
      if (state.report && this.#turns.includes(turn)) {
        const evaluation = turn.evaluation!;
        evaluation.report = state.report;
        evaluation.text = state.text;
        evaluation.issues = state.issues;
        this.#emitResult(evaluation, phase.actionId);
      }
      return;
    }
    if (this.#active !== phase) return;
    const report = state.report;
    const identity =
      report?.result &&
      (state.status === "completed" || state.status === "partial") &&
      report.source.items.some((item) => item.role === "target")
        ? codeEvaluationReportIdentity(report)
        : null;
    turn.evaluation = { ...state, identity: identity?.ok ? identity.identity : null };
    if (report && state.status === "failed" && !hasEvaluationMismatch(report, state.issues)) {
      const frozen = frozenFormalInput(report, reviewMethod(selected, turn.reviewMode));
      if (frozen) {
        this.#retries.set(turn, { selectionId: selected.selectionId, frozen });
        turn.canRetryFormal = true;
      }
    }
    const actionId = phase.suggestionsActionId;
    if (actionId && report && turn.evaluation.identity) {
      const next: ReviewPhase = {
        run: phase.run,
        controller: phase.controller,
        activity: phase.activity,
        turn,
        kind: "suggestions",
        actionId,
      };
      turn.suggestions = runningSuggestions();
      this.#active = next;
      phase.activity.trace.stage = "suggestions";
      phase.activity.checkpoint();
      this.#emitResult(state, phase.actionId);
      if (this.#active !== next) return;
      this.deps.emit("model", "started", "started", actionId);
      await this.#suggest(next, selected, report);
    } else {
      this.#active = undefined;
      turn.progress.endedAt = Date.now();
      phase.activity.finish(state.status);
      if (actionId) turn.suggestions = skippedSuggestions(state.status === "cancelled");
      this.#emitResult(state, phase.actionId);
      if (actionId && turn.suggestions) this.#emitResult(turn.suggestions, actionId);
    }
  }
}
