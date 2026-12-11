import { matchesPinnedCodeReview, prepareReview, renderCodeEvaluation } from "@lorelum/judge";
import {
  type CodeEvaluationReport,
  codeEvaluationReportIdentity,
  validateCodeEvaluationReport,
} from "@lorelum/judge-protocol";
import type { ConfiguredSelection } from "./controller-context.js";
import {
  type FrozenFormalInput,
  frozenFormalInput,
  recordedReviewMode,
  reviewMethod,
} from "./formal-retry.js";
import {
  invalidResponseMessage,
  rateLimitFailureMessage,
  upstreamFailureMessage,
} from "./model-failure.js";
import { restoredProgress } from "./review-activity.js";
import { type ReviewProgress, type ReviewTurn, WorkspaceRejection } from "./workspace-contract.js";

export function checkedReport(input: {
  report: unknown;
  reportIdentity: string;
}): CodeEvaluationReport {
  const checked = validateCodeEvaluationReport(input.report);
  if (!checked.ok) throw new WorkspaceRejection("Invalid evaluation report");
  const identity = codeEvaluationReportIdentity(checked.value);
  if (!identity.ok || identity.identity !== input.reportIdentity)
    throw new WorkspaceRejection("Evaluation identity does not match");
  return checked.value;
}

export function restoreFormalEvaluation(
  input: { report: unknown; reportIdentity: string; userText?: string; progress?: unknown },
  id: string,
  selected: ConfiguredSelection,
  refuseSecrets: (value: unknown) => void,
): { turn: ReviewTurn; frozen: FrozenFormalInput } {
  const report = checkedReport(input);
  const userText = input.userText ?? report.request;
  if (typeof userText !== "string" || !userText.trim())
    throw new WorkspaceRejection("Invalid user text");
  refuseSecrets([report, id, userText]);
  const reviewMode = recordedReviewMode(report);
  const model = reviewMode === "fast" ? selected.fastReviewModel : selected.model;
  const frozen = frozenFormalInput(report, reviewMethod(selected, reviewMode));
  const attempt = report.execution?.attempts[0];
  if (!model || !frozen || !attempt?.startedAt || !attempt.finishedAt || !attempt.failure)
    throw new WorkspaceRejection("Formal evaluation retry is unavailable");
  const prepared = prepareReview(frozen, { model }, frozen);
  if (!prepared.ok || !matchesPinnedCodeReview(prepared.value, frozen.pinned))
    throw new WorkspaceRejection("The saved formal request cannot be reproduced");
  // Only the formal operation has timestamps in the report.
  const startedAt = Date.parse(attempt.startedAt);
  const endedAt = Date.parse(attempt.finishedAt);
  const failure = attempt.failure;
  const progress: ReviewProgress =
    input.progress === undefined
      ? {
          startedAt,
          endedAt,
          githubRequests: 0,
          githubPending: 0,
          modelRequests: 1,
          modelPending: false,
          operations: [
            {
              id: 1,
              kind: "model",
              label: `model.generate(${selected.config.model}) · 正式评价`,
              startedAt,
              durationMs: Math.max(0, endedAt - startedAt),
              status: "failed",
              ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
            },
          ],
        }
      : restoredProgress(input.progress);
  refuseSecrets(progress);
  const message =
    failure.httpStatus === 429
      ? rateLimitFailureMessage()
      : failure.code === "invalid_response"
        ? invalidResponseMessage(failure.httpStatus)
        : failure.code === "upstream_error"
          ? upstreamFailureMessage(failure.httpStatus)
          : failure.message;
  return {
    frozen,
    turn: {
      id,
      userText,
      kind: "evaluation",
      reviewMode,
      progress,
      canRetryFormal: true,
      evaluation: {
        status: "failed",
        identity: null,
        report,
        text: renderCodeEvaluation(report),
        issues: [{ code: failure.code, message: `正式评价：${message}` }],
      },
      suggestions: null,
    },
  };
}
