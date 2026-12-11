import { isModelPortError, type ModelPort } from "@lorelum/judge-runtime";
import type { ConfiguredSelection } from "./controller-context.js";
import { type ReviewMode, reviewMethod } from "./formal-retry.js";
import { reviewFailureMessage } from "./model-failure.js";
import type { ReviewActivity } from "./review-activity.js";
import { beginOperation, finishOperation } from "./review-operations.js";
import {
  type AnalysisKind,
  type ReviewProgress,
  WorkspaceRejection,
} from "./workspace-contract.js";

export type ReviewModelIssue = { code: string; message: string };

export function reviewModelPorts(
  selected: ConfiguredSelection,
  context: {
    kind: AnalysisKind;
    reviewMode: ReviewMode;
    progress: ReviewProgress;
    activity: ReviewActivity;
    signal: AbortSignal;
    isActive: () => boolean;
    onIssue: (issue: ReviewModelIssue) => void;
  },
) {
  const { kind, reviewMode, progress, activity, signal, isActive, onIssue } = context;
  const mode = kind === "suggestions" ? "standard" : reviewMode;
  const port = mode === "fast" ? selected.fastReviewModel! : selected.model;
  let queue = Promise.resolve();
  const model: ModelPort = {
    generate: (request) => {
      const call = queue.then(async () => {
        if (!isActive() || signal.aborted || request.signal.aborted)
          throw new WorkspaceRejection("Review cancelled");
        progress.modelRequests++;
        progress.modelPending = true;
        const recovering = request.runId.startsWith("code-recovery-");
        const callStage =
          kind === "suggestions"
            ? "suggestions"
            : recovering || request.runId.startsWith("code-preparation-")
              ? "preparation"
              : "formal";
        const stage =
          callStage === "suggestions"
            ? "生成修改建议"
            : recovering
              ? "补充核实证据"
              : callStage === "preparation"
                ? `准备证据（第 ${request.stepIndex + 1} 轮）`
                : "正式评价";
        const operation = beginOperation(
          progress,
          "model",
          `model.generate(${selected.config.model}) · ${stage}${mode === "fast" ? " · 快速（关闭深度思考）" : ""}`,
        );
        try {
          const response = await activity.generate(callStage, operation, port, {
            ...request,
            signal: AbortSignal.any([signal, request.signal]),
          });
          finishOperation(operation, "completed");
          return response;
        } catch (error) {
          finishOperation(operation, signal.aborted ? "cancelled" : "failed");
          if (isModelPortError(error)) {
            if (error.httpStatus !== undefined) operation.httpStatus = error.httpStatus;
            if (isActive()) {
              onIssue({ code: error.code, message: `${stage}：${reviewFailureMessage(error)}` });
            }
          } else if (
            isActive() &&
            error instanceof WorkspaceRejection &&
            error.code === "credential_disclosure_refused"
          ) {
            onIssue({ code: error.code, message: "评价或建议材料包含模型凭据，已阻止发送。" });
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
  return { model, method: reviewMethod(selected, mode), signal, allowModelDisclosure: true };
}
