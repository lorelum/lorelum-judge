import type { CodeEvaluationReport, CodeSuggestionReport } from "@lorelum/judge-protocol";
import { Button } from "@lorelum/lumen-ui/components/button";
import { Message } from "@lorelum/lumen-ui/pro/message";
import { memo, useEffect, useMemo, useState } from "react";
import { readEvaluation } from "./evaluation-reading.js";
import { readObservations } from "./reading-observations.js";
import { readReviewInput } from "./review-input.js";
import { hasEvaluationMismatch, invalidEvaluationMessage } from "./review-validity.js";
import { CopyReportText, ReportDetails, TurnActivity, TurnDiagnostic } from "./turn-details.js";
import type { ActionPayloads } from "./workspace-actions.js";
import type { Submission, WorkspaceConnectionView } from "./workspace-connection.js";
import type { AnalysisKind, AnalysisResult, ReviewTurn } from "./workspace-contract.js";

const analysisLabels = { evaluation: "代码评价", suggestions: "修改建议" };
const analysisStatuses = {
  idle: "尚未开始",
  running: "进行中",
  completed: "已完成",
  partial: "部分完成",
  failed: "未完成",
  cancelled: "已取消",
};

// Quote one recorded finding, not each criterion or location it affects.
function briefFinding(title: string, impact: string): string {
  const excerpt = (value: string, limit: number) => {
    const text = value.trim().replace(/\s+/g, " ");
    return text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
  };
  const heading = excerpt(title, 72);
  const effect = excerpt(impact, 160);
  return heading === effect ? heading : `${heading}：${effect}`;
}

function readAnalysis(
  kind: AnalysisKind,
  result: AnalysisResult,
  progress: ReviewTurn["progress"],
): { summary: string; details?: string; hideReport?: boolean } {
  const report = kind === "evaluation" ? (result.report as CodeEvaluationReport | null) : null;
  if (kind === "evaluation" && hasEvaluationMismatch(report, result.issues))
    return {
      hideReport: true,
      summary:
        !report && !result.text && result.observations?.length
          ? readObservations(result.observations, result.issues, result.materialGaps)
          : invalidEvaluationMessage,
    };
  if (report?.result) return readEvaluation(report);
  const issues = (result.issues ?? []).map((issue) => issue.message);
  const status = `${analysisLabels[kind]}${analysisStatuses[result.status]}。`;
  if (kind === "evaluation") {
    if (result.status !== "running") {
      const lastModel = progress.operations.findLast((call) => call.kind === "model");
      const lastError = progress.operations.findLast((call) => call.status === "failed");
      const files = new Set(
        report?.source.items.filter((item) => item.role === "target").map((item) => item.path),
      );
      const context: string[] = [];
      if (progress.githubRequests && files.size)
        context.push(`已从 GitHub 读到 ${files.size} 个目标文件的内容。`);
      else if (report?.source.comparisons.length && progress.githubRequests)
        context.push("已取得 PR 的版本对比。");
      if (lastModel?.status === "cancelled")
        context.push(`第 ${progress.modelRequests} 次模型请求已取消。`);
      else if (progress.githubRequests && !progress.modelRequests)
        context.push("本轮已有 GitHub 请求，尚未调用模型。");
      const reason =
        result.status === "cancelled" ? "审查已停止，未能得出结论。" : "这次审查未能得出结论。";
      const detail = issues.at(-1);
      if (detail) context.push(detail);
      else if (lastError?.httpStatus !== undefined)
        context.push(
          `${lastError.kind === "model" ? "模型服务" : "GitHub"}曾返回 HTTP ${lastError.httpStatus}。`,
        );
      if (lastError?.kind === "github" && lastError.httpStatus === 404)
        context.push("请核对 PR 链接，并确认基础仓库和来源仓库均可公开访问。");
      return { summary: [reason, context.join("")].filter(Boolean).join("\n\n") };
    }
  } else {
    const report = result.report as CodeSuggestionReport | null;
    const suggestions = report?.result?.suggestions ?? [];
    if (report?.result) {
      const required = suggestions.filter((item) => item.category === "required").length;
      const first = suggestions.find((item) => item.category === "required") ?? suggestions[0];
      const outcome = `${analysisStatuses[result.status]}。共 ${suggestions.length} 条建议${required ? `，其中 ${required} 条需要处理` : ""}。`;
      return {
        summary: first ? `${outcome}\n${briefFinding(first.direction, first.impact)}` : outcome,
      };
    }
    const firstGap = report?.gaps[0];
    if (firstGap) issues.push(firstGap.message);
  }
  return { summary: [status, ...[...new Set(issues)].slice(0, 3)].join("\n\n") };
}

function reviewDiagnostic(result: AnalysisResult): string {
  const report = result.report as CodeEvaluationReport | CodeSuggestionReport | null;
  const lines: string[] = [];
  for (const [label, issues] of [
    ["宿主错误码", result.issues],
    ["评价记录", report && "source" in report ? report.issues : null],
  ] as const) {
    if (!Array.isArray(issues)) continue;
    const codes = new Set<string>();
    for (const issue of issues) if (typeof issue?.code === "string") codes.add(issue.code);
    if (codes.size) lines.push(`${label}：${[...codes].join(", ")}`);
  }
  if (Array.isArray(result.issues)) {
    for (const issue of result.issues) {
      if (
        (issue?.code === "network_error" || issue?.code === "timeout") &&
        typeof issue.message === "string"
      )
        lines.push(`传输诊断：${issue.message}`);
    }
  }
  if (report && "execution" in report) {
    for (const attempt of report.execution?.attempts ?? []) {
      if (!attempt.startedAt || !attempt.finishedAt) continue;
      const ms = Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt);
      if (Number.isFinite(ms))
        lines.push(`正式评价：${(ms / 1000).toFixed(1)} 秒（${attempt.status}）`);
    }
  }
  return lines.join("\n");
}

// Style the reader's headings without parsing its prose as HTML or changing the copied text.
const ActionBrief = memo(function ActionBrief({ text }: { text: string }) {
  return (
    <span className="action-brief">
      {text.split("\n\n").map((block, index) => {
        const lineEnd = block.indexOf("\n");
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: Immutable text runs have no component state.
          <span key={index}>
            {index > 0 && "\n\n"}
            {lineEnd !== -1 ? (
              <>
                <strong>{block.slice(0, lineEnd)}</strong>
                {block.slice(lineEnd)}
              </>
            ) : index === 0 ? (
              <strong>{block}</strong>
            ) : (
              block
            )}
          </span>
        );
      })}
    </span>
  );
});

function AnalysisReply({
  kind,
  result,
  progress,
  savedPullHead,
}: {
  kind: AnalysisKind;
  result: AnalysisResult;
  progress: ReviewTurn["progress"];
  savedPullHead?: string | undefined;
}) {
  const {
    summary: reading,
    details,
    hideReport,
  } = useMemo(() => readAnalysis(kind, result, progress), [kind, result, progress]);
  const summary =
    savedPullHead && !(kind === "evaluation" && result.report?.result)
      ? `${reading}\n\n本轮使用已保存的 PR 版本 ${savedPullHead.slice(0, 8)}，GitHub 当前版本未核验。`
      : reading;
  const hasConclusion =
    (!hideReport && !!result.report?.result) ||
    (!result.report && !result.text && !!result.observations?.length);
  const brief = !hideReport && result.bodyFormat === "action-brief";
  const readable = details ? `${summary}\n\n${details}` : summary;
  return (
    <>
      <Message.Content variant="plain" className="message-content">
        {brief ? <ActionBrief text={readable} /> : summary}
      </Message.Content>
      {kind === "evaluation" ? (
        <div className="evaluation-report">
          {!brief && details && <p className="result-text">{details}</p>}
          {hasConclusion && (
            <div>
              <CopyReportText
                text={readable}
                label={result.observations?.length ? "复制局部观察" : "复制评价报告"}
              />
            </div>
          )}
          {result.text && !hideReport && (
            <ReportDetails
              text={result.text}
              title={hasConclusion ? "查看审查记录（逐项判断与依据）" : "查看取材与运行记录"}
              copyLabel="复制审查记录"
            />
          )}
        </div>
      ) : (
        result.text && (
          <ReportDetails text={result.text} title="查看完整报告与证据" copyLabel="复制完整报告" />
        )
      )}
    </>
  );
}

function skippedAdvice(kind: AnalysisKind, result: AnalysisResult): boolean {
  return (
    kind === "suggestions" &&
    Array.isArray(result.issues) &&
    result.issues.some(
      (issue) => issue?.code === "evaluation_unusable" || issue?.code === "evaluation_cancelled",
    )
  );
}

export function ReviewResults({
  turn,
  connection,
  planningMode,
}: {
  turn: ReviewTurn;
  connection: WorkspaceConnectionView;
  planningMode: boolean;
}) {
  return (
    <>
      <TurnActivity progress={turn.progress} now={connection.progressNow} />
      {turn.kind === "evaluation" && (
        <p className="muted">
          {turn.reviewMode === "fast" ? "快速评价 · 优先审查关键片段" : "标准评价"}
          {turn.retryOf && " · 复用原轮固定的来源、计划和证据，未重新核验当前来源"}
        </p>
      )}
      {turn.trace && <TurnDiagnostic trace={turn.trace} report={turn.evaluation?.report} />}
      {turn.savedPullHead && turn.evaluation?.status === "running" && (
        <p role="status">使用已保存的 PR 版本 {turn.savedPullHead}，当前版本未核验。</p>
      )}
      {(["evaluation", "suggestions"] as const).map((kind) => {
        const result = turn[kind];
        if (
          !result ||
          result.status === "idle" ||
          result.status === "running" ||
          skippedAdvice(kind, result)
        )
          return null;
        const diagnostic = result.status !== "completed" && reviewDiagnostic(result);
        return (
          <Message key={kind} from="assistant" className="chat-message assistant">
            <Message.Header className="message-label">{analysisLabels[kind]}</Message.Header>
            <AnalysisReply
              kind={kind}
              result={result}
              progress={turn.progress}
              savedPullHead={turn.savedPullHead}
            />
            {kind === "evaluation" && turn.canRetryFormal && (
              <Button
                disabled={planningMode || !connection.canStart}
                onClick={() => {
                  if (connection.canSubmit())
                    void connection.action("evaluation.retry", { turnId: turn.id });
                }}
              >
                用本轮已读取的代码继续评价
              </Button>
            )}
            {diagnostic && (
              <ReportDetails title="查看诊断" text={diagnostic} copyLabel="复制诊断" />
            )}
          </Message>
        );
      })}
    </>
  );
}

type ReviewRequest =
  | {
      kind: "evaluation";
      payload: Pick<
        ActionPayloads["evaluation.start"],
        "target" | "request" | "includeSuggestions" | "reviewMode"
      >;
    }
  | {
      kind: "suggestions";
      payload: Pick<ActionPayloads["suggestions.start"], "evaluationIdentity">;
    };

export function reviewRequest(
  text: string,
  wholeSnippet: boolean,
  evaluationIdentity: string | null | undefined,
  reviewMode?: "fast" | "standard",
): ReviewRequest | { kind: "chat" } | { kind: "error"; message: string } {
  const { request, snippet, pullRequests, includeSuggestions, unclosedFence } = wholeSnippet
    ? {
        snippet: text,
        request: "",
        pullRequests: [],
        includeSuggestions: false,
        unclosedFence: false,
      }
    : readReviewInput(text);
  if (unclosedFence) return { kind: "error", message: "代码块未关闭，请补上结尾的围栏。" };
  if (pullRequests.length > 1 || (pullRequests.length && snippet !== null))
    return { kind: "error", message: "每次只能评价一个来源，请只保留一个 PR 链接或代码。" };
  if (snippet !== null && !snippet.trim())
    return { kind: "error", message: "代码块是空的，请粘贴代码或提供公开 GitHub PR 链接。" };
  const target =
    pullRequests[0] ?? (snippet === null ? undefined : { kind: "snippet" as const, text: snippet });
  if (target) {
    return {
      kind: "evaluation",
      payload: {
        target,
        ...(reviewMode ? { reviewMode } : {}),
        ...(request ? { request } : {}),
        ...(includeSuggestions ? { includeSuggestions: true } : {}),
      },
    };
  }
  if (!includeSuggestions) return { kind: "chat" };
  return evaluationIdentity
    ? { kind: "suggestions", payload: { evaluationIdentity } }
    : { kind: "error", message: "请先贴上代码或公开 GitHub PR 链接，评价后才能给出修改建议。" };
}

export function useSubmitReview(
  connection: WorkspaceConnectionView,
  startConversationScope: () => void,
) {
  const { state, beginTask, finishTask, action } = connection;
  const [submittedReview, setSubmittedReview] = useState<(Submission & { id: string }) | null>(
    null,
  );
  useEffect(() => {
    if (!submittedReview) return;
    if (connection.connectionIssue) submittedReview.restore();
    const turn = state?.reviewTurns.find((item) => item.id === submittedReview.id);
    if (!turn || turn.progress.endedAt === undefined) return;
    if (
      [turn.evaluation, turn.suggestions].some(
        (result) => result?.status === "cancelled" || result?.status === "failed",
      )
    )
      submittedReview.restore();
    setSubmittedReview(null);
  }, [submittedReview, state?.reviewTurns, connection.connectionIssue]);

  return async (
    review: ReviewRequest,
    common: { turnId: string; selectionId: string; userText: string },
    submit: () => Submission,
  ) => {
    const { turnId } = common;
    const task = beginTask("review", turnId);
    if (!task) return;
    const submission = submit();
    setSubmittedReview({ ...submission, id: turnId });
    try {
      const started =
        review.kind === "evaluation"
          ? await action("evaluation.start", { ...common, ...review.payload }, task)
          : await action("suggestions.start", { ...common, ...review.payload }, task);
      if (started) {
        task.observe(started.activeRuns.review);
        if (review.kind === "evaluation") startConversationScope();
      } else {
        submission.restore();
        setSubmittedReview(null);
      }
    } finally {
      finishTask(task);
    }
  };
}
