import { randomUUID } from "node:crypto";
import { type EvaluateCodeResult, evaluateCode, generateCodeSuggestions } from "@lorelum/judge";
import {
  type CodeEvaluationReport,
  type CodeSuggestionReport,
  codeEvaluationReportIdentity,
  type Identity,
} from "@lorelum/judge-protocol";
import { isModelPortError, type ModelPort } from "@lorelum/judge-runtime";
import {
  describeEndpoint,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  PROVIDER_ADAPTER_VERSION,
  PROVIDER_LABEL,
} from "@lorelum/provider-openai-compatible";
import { chatFailureMessage, newProgress } from "./chat-controller.js";
import type { ConfiguredSelection, Emit, ResetReason } from "./controller-context.js";
import { pullRequestRepositories } from "./github-pull.js";
import { parsePullRequestUrl } from "./review-input.js";
import type { TaskRun } from "./task-stop.js";
import type { ActionPayloads, WorkspaceCommand } from "./workspace-actions.js";
import {
  type AnalysisResult,
  type ReviewOperation,
  type ReviewProgress,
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
  track(work: Promise<void>): void;
}

type ReviewPhase = {
  readonly run: TaskRun;
  readonly controller: AbortController;
  readonly turn: ReviewTurn;
  readonly kind: ReviewTurn["kind"];
  readonly actionId: string;
  readonly suggestionsActionId?: string;
  modelIssue?: { code: string; message: string };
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

function reviewMethod(selected: ConfiguredSelection) {
  const { model, ...decoding } = selected.config;
  return {
    kind: "llm" as const,
    provider: {
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      adapterVersion: PROVIDER_ADAPTER_VERSION,
    },
    endpointIdentity: describeEndpoint(selected.endpoint).identity,
    model: { provider: PROVIDER_LABEL, name: model },
    ...(Object.keys(decoding).length ? { decoding } : {}),
  };
}

function beginOperation(progress: ReviewProgress, kind: ReviewOperation["kind"], label: string) {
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
}

function finishOperation(
  operation: ReviewOperation,
  status: Exclude<ReviewOperation["status"], "running">,
) {
  if (operation.status !== "running") return;
  operation.status = status;
  operation.durationMs = Math.max(0, Date.now() - operation.startedAt);
}

function observedGitHub(
  phase: ReviewPhase,
  refuseSecrets: ReviewDependencies["refuseSecrets"],
): typeof fetch {
  const { progress } = phase.turn;
  const { signal } = phase.controller;
  return Object.assign(
    async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
      signal.throwIfAborted();
      const request = url instanceof Request ? url : undefined;
      const target = new URL(request?.url ?? String(url));
      // Fork names and file paths can originate in untrusted GitHub responses.
      refuseSecrets(target.href);
      if (target.href.includes("%")) refuseSecrets(decodeURIComponent(target.href));
      const method = options?.method ?? request?.method ?? "GET";
      const query = new URLSearchParams();
      for (const key of ["page", "per_page", "recursive"]) {
        const value = target.searchParams.get(key);
        if (value !== null && /^\d+$/.test(value)) query.set(key, value);
      }
      progress.githubRequests++;
      progress.githubPending++;
      const operation = beginOperation(
        progress,
        "github",
        `${method} ${target.pathname}${query.size ? `?${query}` : ""}`,
      );
      try {
        const response = await fetch(url, options);
        operation.httpStatus = response.status;
        finishOperation(operation, response.ok ? "completed" : "failed");
        return response;
      } catch (error) {
        finishOperation(operation, signal.aborted ? "cancelled" : "failed");
        throw error;
      } finally {
        progress.githubPending--;
      }
    },
    { preconnect: fetch.preconnect },
  );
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

  constructor(private readonly deps: ReviewDependencies) {}

  get run(): TaskRun | null {
    return this.#active?.run ?? null;
  }

  hasTurn(id: string): boolean {
    return this.#turns.some((turn) => turn.id === id);
  }

  get selectedEvaluation(): { identity: Identity; report: CodeEvaluationReport } | null {
    const evaluation = this.#evaluationTurn?.evaluation;
    return evaluation?.report && evaluation.identity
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
    if (reason === "modelChanged" || reason === "closed") this.#modelEpoch++;
    if (reason === "pullRequestPlan") this.#evaluationTurn = undefined;
    this.#cancel();
  }

  execute(command: ReviewCommand): void {
    const { action, payload } = command;
    switch (action) {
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
        const phase = this.#start(
          "evaluation",
          id,
          userText,
          payload.includeSuggestions ? randomUUID() : undefined,
        );
        this.deps.track(this.#evaluate(phase, selected, target, payload.request));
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
    suggestionsActionId?: string,
  ): ReviewPhase {
    if (this.#active || this.deps.backgroundBusy())
      throw new WorkspaceRejection("Another background operation is running");
    const epoch = this.#modelEpoch;
    this.deps.replacePlan();
    // Revoking the previous plan can notify subscribers synchronously.
    if (this.#modelEpoch !== epoch) throw new WorkspaceRejection("Review cancelled");
    const turn: ReviewTurn = {
      id,
      userText,
      kind,
      progress: newProgress(),
      evaluation:
        kind === "evaluation"
          ? { status: "running", identity: null, report: null, text: null, issues: null }
          : null,
      suggestions: kind === "suggestions" ? runningSuggestions() : null,
    };
    const phase: ReviewPhase = {
      run: { identity: randomUUID(), requestId: id },
      controller: new AbortController(),
      turn,
      kind,
      actionId: id,
      ...(suggestionsActionId === undefined ? {} : { suggestionsActionId }),
    };
    this.#active = phase;
    if (kind === "evaluation") this.#evaluationTurn = turn;
    if (this.#turns.length === 40) this.#turns.shift();
    this.#turns.push(turn);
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
    for (const operation of turn.progress.operations) finishOperation(operation, "cancelled");
    turn[phase.kind]!.status = "cancelled";
    if (phase.suggestionsActionId) turn.suggestions = skippedSuggestions(true);
    this.deps.emit("model", "result", "cancelled", phase.actionId);
    if (phase.suggestionsActionId)
      this.deps.emit("model", "result", "cancelled", phase.suggestionsActionId);
  }

  #ports(phase: ReviewPhase, selected: ConfiguredSelection) {
    const { progress } = phase.turn;
    const { signal } = phase.controller;
    let queue = Promise.resolve();
    const model: ModelPort = {
      generate: (request) => {
        const call = queue.then(async () => {
          if (this.#active !== phase || signal.aborted || request.signal.aborted)
            throw new WorkspaceRejection("Review cancelled");
          progress.modelRequests++;
          progress.modelPending = true;
          const stage =
            phase.kind === "suggestions"
              ? "生成修改建议"
              : request.runId.startsWith("code-preparation-")
                ? `准备证据（第 ${request.stepIndex + 1} 轮）`
                : "正式评价";
          const operation = beginOperation(
            progress,
            "model",
            `model.generate(${selected.config.model}) · ${stage}`,
          );
          try {
            const response = await selected.model.generate({
              ...request,
              signal: AbortSignal.any([signal, request.signal]),
            });
            finishOperation(operation, "completed");
            return response;
          } catch (error) {
            finishOperation(operation, signal.aborted ? "cancelled" : "failed");
            if (isModelPortError(error)) {
              if (error.httpStatus !== undefined) operation.httpStatus = error.httpStatus;
              if (this.#active === phase)
                phase.modelIssue = { code: error.code, message: chatFailureMessage(error) };
            } else if (
              this.#active === phase &&
              error instanceof WorkspaceRejection &&
              error.code === "credential_disclosure_refused"
            ) {
              phase.modelIssue = {
                code: error.code,
                message: "评价或建议材料包含模型凭据，已阻止发送。",
              };
            }
            throw error;
          } finally {
            progress.modelPending = false;
          }
        });
        queue = call.then(
          () => undefined,
          () => undefined,
        );
        return call;
      },
    };
    return { model, method: reviewMethod(selected), signal, allowModelDisclosure: true };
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
    this.#emitResult(state, phase.actionId);
  }

  async #readEvaluation(
    phase: ReviewPhase,
    selected: ConfiguredSelection,
    target: Target,
    request?: string,
  ): Promise<EvaluateCodeResult> {
    const input = { target, ...(request === undefined ? {} : { request }) };
    const ports = this.#ports(phase, selected);
    if (typeof target !== "string") return evaluateCode(input, ports);
    const githubFetch = observedGitHub(phase, (url) => this.deps.refuseSecrets(url));
    const token = this.deps.githubToken;
    const source = await pullRequestRepositories(target, ports.signal, token, githubFetch);
    if (!source.repositories)
      return {
        ok: false,
        issues: [{ path: "$.target", code: "github_pr_unavailable", message: source.error }],
      };
    return evaluateCode(input, {
      ...ports,
      limits: { evidenceBudget: 112_000 },
      sources: {
        github: {
          repositories: source.repositories,
          fetch: githubFetch,
          ...(token ? { token } : {}),
        },
      },
    });
  }

  async #evaluate(
    phase: ReviewPhase,
    selected: ConfiguredSelection,
    target: Target,
    request?: string,
  ): Promise<void> {
    if (this.#active !== phase) return;
    const epoch = this.#modelEpoch;
    const state = await settle(phase, () => this.#readEvaluation(phase, selected, target, request));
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
    const actionId = phase.suggestionsActionId;
    if (actionId && report && turn.evaluation.identity) {
      const next: ReviewPhase = {
        run: phase.run,
        controller: phase.controller,
        turn,
        kind: "suggestions",
        actionId,
      };
      turn.suggestions = runningSuggestions();
      this.#active = next;
      this.#emitResult(state, phase.actionId);
      if (this.#active !== next) return;
      this.deps.emit("model", "started", "started", actionId);
      await this.#suggest(next, selected, report);
    } else {
      this.#active = undefined;
      turn.progress.endedAt = Date.now();
      if (actionId) turn.suggestions = skippedSuggestions(state.status === "cancelled");
      this.#emitResult(state, phase.actionId);
      if (actionId && turn.suggestions) this.#emitResult(turn.suggestions, actionId);
    }
  }
}
