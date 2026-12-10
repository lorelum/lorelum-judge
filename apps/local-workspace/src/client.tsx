import type { CodeEvaluationReport, CodeSuggestionReport } from "@lorelum/judge-protocol";
import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { Message } from "@lorelum/lumen-ui/pro/message";
import { PromptInput } from "@lorelum/lumen-ui/pro/prompt-input";
import { LumenProvider } from "@lorelum/lumen-ui/themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { DisclosureView, pretty } from "./disclosure-view.js";
import { readEvaluation } from "./evaluation-reading.js";
import { type ExecutionFormHandle, ExecutionPermissions } from "./execution-permissions.js";
import { pullRequestIdentity, readReviewInput } from "./review-input.js";
import type { ActionPayloads } from "./workspace-actions.js";
import {
  clearSubmittedDraft,
  type Submission,
  useWorkspaceConnection,
} from "./workspace-connection.js";
import type {
  AnalysisKind,
  AnalysisResult,
  ChatMessage,
  OrdinaryTurn,
  Plan,
  ReviewTurn,
  WorkspaceState,
} from "./workspace-contract.js";
import { ModelSettings, ProjectSettings } from "./workspace-settings.js";
import "./style.css";

function portablePlan({ plan, acceptanceProposed }: Plan): string {
  const sections: [string, string[]][] = [
    ["范围", plan.scope],
    ["修改步骤", plan.steps.map((step) => step.description)],
    ["验证", plan.checks.map((check) => check.description)],
    [
      acceptanceProposed ? "完成标准（提议）" : "完成标准",
      plan.task.acceptance.map((item) => item.text),
    ],
    ["不在范围内", plan.nonGoals],
    ["待确认", [...plan.missing, ...plan.conflicts.map((item) => item.description)]],
  ];
  return [
    `# ${plan.goal}`,
    ...sections
      .filter(([, items]) => items.length)
      .map(([heading, items]) => `## ${heading}\n${items.map((item) => `- ${item}`).join("\n")}`),
  ].join("\n\n");
}
type ConversationMessage = ChatMessage & {
  label?: string;
  turnId?: string;
  at: number;
};
const executionReviewStatuses = {
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
  not_started: "未开始",
  unavailable: "不可用",
};
function planTargetsPullRequest(plan: Plan, target: string): boolean {
  return plan.plan.sources.some((source) => {
    if (source.kind !== "reference") return false;
    if (source.id === "pull-request") return pullRequestIdentity(source.locator) === target;
    if (source.id !== "evaluation" || !source.locator.startsWith("evaluation:")) return false;
    try {
      const report = JSON.parse(source.content) as Pick<CodeEvaluationReport, "source">;
      return report.source.comparisons.some(
        (comparison) =>
          comparison.kind === "pull:merge-base" &&
          pullRequestIdentity(comparison.source) === target,
      );
    } catch {
      return false;
    }
  });
}
const ordinaryReplyLabel = "模型回复";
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
  progress: WorkspaceState["reviewProgress"],
): { summary: string; details?: string } {
  const report = kind === "evaluation" ? (result.report as CodeEvaluationReport | null) : null;
  if (report?.result) return readEvaluation(report);
  const recordedIssues = Array.isArray(result.issues) ? result.issues : [];
  const timedOut = recordedIssues.some((issue) => issue?.code === "review_timeout");
  const issues = recordedIssues
    .filter((issue) => issue?.code !== "review_timeout" && typeof issue?.message === "string")
    .map((issue) => issue.message as string);
  const status = timedOut
    ? `${analysisLabels[kind]}超时（3 分钟）。`
    : `${analysisLabels[kind]}${analysisStatuses[result.status]}。`;
  if (kind === "evaluation") {
    if (result.status !== "running") {
      const lastModel = progress?.operations?.findLast((call) => call.kind === "model");
      const lastError = progress?.operations?.findLast((call) => call.status === "failed");
      const files = new Set(
        report?.source.items.filter((item) => item.role === "target").map((item) => item.path),
      );
      const context: string[] = [];
      if (progress?.githubRequests && files.size)
        context.push(`已从 GitHub 读到 ${files.size} 个目标文件的内容。`);
      else if (report?.source.comparisons.length && progress?.githubRequests)
        context.push("已取得 PR 的版本对比。");
      if (lastModel?.status === "cancelled")
        context.push(`第 ${progress?.modelRequests} 次模型请求在返回前被取消。`);
      else if (progress?.githubRequests && !progress.modelRequests)
        context.push("任务停在读取 PR 资料这一步，还没开始模型评价。");
      const reason = timedOut
        ? "审查达到 3 分钟时限，未能得出结论。"
        : result.status === "cancelled"
          ? "审查已停止，未能得出结论。"
          : "这次审查未能得出结论。";
      const detail = issues.at(-1);
      if (detail) context.push(detail);
      else if (lastError?.httpStatus !== undefined)
        context.push(
          `${lastError.kind === "model" ? "模型服务" : "GitHub"}曾返回 HTTP ${lastError.httpStatus}。`,
        );
      if (lastError?.kind === "github" && lastError.httpStatus === 404)
        context.push("请核对 PR 链接，并确认基础仓库和来源仓库均可公开访问。");
      if (timedOut)
        context.push(
          progress?.githubRequests
            ? "可以贴出最关心的那段 diff，先审这部分。"
            : "可以稍后重新发送这段代码，再试一次。",
        );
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

function CopyReportText({ text, label }: { text: string; label: string }) {
  const [notice, setNotice] = useState<{ text: string; message: string } | null>(null);
  return (
    <>
      <Button
        size="sm"
        variant="flat"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setNotice({ text, message: "已复制" });
          } catch {
            setNotice({ text, message: "复制失败，可选中文字复制。" });
          }
        }}
      >
        {label}
      </Button>
      <span role="status">{notice?.text === text ? notice.message : ""}</span>
    </>
  );
}

function ReviewDiagnostic({ text }: { text: string }) {
  return (
    <details className="result-panel">
      <summary>查看诊断</summary>
      <pre className="result-text">{text}</pre>
      <CopyReportText text={text} label="复制诊断" />
    </details>
  );
}

function ReportDetails({
  text,
  title,
  copyLabel,
}: {
  text: string;
  title: string;
  copyLabel: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="result-panel" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {open && (
        <>
          <CopyReportText text={text} label={copyLabel} />
          <p className="result-text">{text}</p>
        </>
      )}
    </details>
  );
}

function AnalysisReply({
  kind,
  result,
  progress,
}: {
  kind: AnalysisKind;
  result: AnalysisResult;
  progress: ReviewTurn["progress"];
}) {
  const { summary, details } = useMemo(
    () => readAnalysis(kind, result, progress),
    [kind, result, progress],
  );
  return (
    <>
      <Message.Content variant="plain" className="message-content">
        {summary}
      </Message.Content>
      {kind === "evaluation" ? (
        <div className="evaluation-report">
          {details && <p className="result-text">{details}</p>}
          <div>
            <CopyReportText
              text={details ? `${summary}\n\n${details}` : summary}
              label="复制评价报告"
            />
          </div>
          {result.text && (
            <ReportDetails
              text={result.text}
              title="查看审查记录（逐项判断与依据）"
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

function ReviewActivity({ progress, now }: { progress: ReviewTurn["progress"]; now: number }) {
  const elapsed = Math.max(0, Math.floor(((progress.endedAt ?? now) - progress.startedAt) / 1000));
  const stage =
    progress.endedAt !== undefined
      ? "任务结束"
      : progress.modelPending
        ? "等待模型回复"
        : progress.githubPending
          ? "读取 GitHub"
          : "处理中";
  return (
    <section className="review-activity" aria-label="本轮调用记录">
      <span>
        {stage} · 用时 {elapsed} 秒
      </span>
      {progress.endedAt !== undefined && !progress.githubRequests && !progress.modelRequests && (
        <p>本轮未调用 GitHub API 或模型。</p>
      )}
      {(["github", "model"] as const).map((kind) => {
        const count = kind === "github" ? progress.githubRequests : progress.modelRequests;
        if (!count) return null;
        const calls = progress.operations?.filter((call) => call.kind === kind) ?? [];
        return (
          <details key={kind}>
            <summary>
              {kind === "github" ? "GitHub API" : "模型调用"} · {count} 次
            </summary>
            {count > calls.length && <p>显示最近 {calls.length} 次调用</p>}
            <ol aria-label={kind === "github" ? "GitHub API 调用记录" : "模型调用记录"}>
              {calls.map((call) => (
                <li key={call.id}>
                  <code>{call.label}</code>
                  <span className="activity-status">
                    {
                      {
                        running: "进行中",
                        completed: "已返回",
                        failed: "失败",
                        cancelled: "已取消",
                      }[call.status]
                    }
                    {call.httpStatus !== undefined && ` · HTTP ${call.httpStatus}`}
                    {call.durationMs !== undefined
                      ? ` · ${(call.durationMs / 1000).toFixed(1)} 秒`
                      : call.status === "running" && call.startedAt !== undefined
                        ? ` · ${Math.max(0, Math.floor((now - call.startedAt) / 1000))} 秒`
                        : ""}
                  </span>
                </li>
              ))}
            </ol>
          </details>
        );
      })}
    </section>
  );
}

function ReviewResults({ turn, now }: { turn: ReviewTurn; now: number }) {
  return (
    <>
      <ReviewActivity progress={turn.progress} now={now} />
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
            <AnalysisReply kind={kind} result={result} progress={turn.progress} />
            {diagnostic && <ReviewDiagnostic text={diagnostic} />}
          </Message>
        );
      })}
    </>
  );
}

function ChatResult({ turn, now }: { turn: OrdinaryTurn; now: number }) {
  const reply =
    turn.reply ??
    (turn.status === "failed"
      ? "模型请求失败。"
      : turn.status === "cancelled"
        ? "已取消本次对话。"
        : "");
  return (
    <>
      <ReviewActivity progress={turn.progress} now={now} />
      {reply && (
        <Message
          from={turn.status === "completed" ? "assistant" : "system"}
          className="chat-message assistant"
        >
          <Message.Header className="message-label">
            {turn.status === "completed" ? ordinaryReplyLabel : "对话状态"}
          </Message.Header>
          <Message.Content variant="plain" className="message-content">
            {reply}
          </Message.Content>
          {turn.status === "completed" && (
            <Message.Actions>
              <Message.Copy value={reply} />
            </Message.Actions>
          )}
        </Message>
      )}
    </>
  );
}

function App() {
  const connection = useWorkspaceConnection();
  const {
    state,
    events,
    stream,
    error,
    setError,
    action,
    canStart,
    canSubmit,
    beginTask,
    beginDisclosure,
    finishTask,
    stopAction,
    stopping,
    requestPending,
    hostRunning,
    progressNow,
  } = connection;
  const [settings, setSettings] = useState<"model" | "project" | null>(null);
  const [planningMode, setPlanningMode] = useState(false);
  const [draft, setDraft] = useState({ text: "" });
  const conversationInput = draft.text;
  const [wholeSnippet, setWholeSnippet] = useState(false);
  const [localMessages, setLocalMessages] = useState<ConversationMessage[]>([]);
  const appendMessage = useCallback(
    (role: ChatMessage["role"], content: string, label?: string) => {
      const message = { role, content, at: Date.now(), ...(label ? { label } : {}) };
      setLocalMessages((messages) => [...messages, message]);
    },
    [],
  );
  const messagesRef = useRef<HTMLDivElement>(null);
  const beforeConversationScope = useRef(new Set<string | ConversationMessage>());
  const [submittedReview, setSubmittedReview] = useState<(Submission & { id: string }) | null>(
    null,
  );
  const [submittedPlan, setSubmittedPlan] = useState<{
    submission: Submission;
    previewId: string;
    sequence: number;
  } | null>(null);
  const [resolution, setResolution] = useState<{
    identity: string;
    revision: number;
    ids: string[];
  } | null>(null);
  const selectedConflicts =
    resolution &&
    resolution.identity === state?.plan?.identity &&
    resolution.revision === state?.plan?.revision
      ? resolution.ids
      : [];
  const [trackingPlan, setTrackingPlan] = useState(false);
  const seenPlan = useRef("");
  const [newPlan, setNewPlan] = useState(false);
  const [executionReview, setExecutionReview] = useState(false);
  const executionForm = useRef<ExecutionFormHandle>(null);
  useEffect(() => {
    if (!submittedPlan || !state || state.sequence < submittedPlan.sequence) return;
    if (state.disclosure?.identity !== submittedPlan.previewId) {
      submittedPlan.submission.restore();
      setSubmittedPlan(null);
    }
  }, [submittedPlan, state]);

  const turns = useMemo(() => {
    const retained = [...(state?.chatTurns ?? []), ...(state?.reviewTurns ?? [])];
    return new Map(retained.map((turn) => [turn.id, turn]));
  }, [state?.chatTurns, state?.reviewTurns]);
  const conversation = useMemo(() => {
    // The tab owns planning messages and notices, not copies of retained host turns.
    const messages = [...localMessages];
    for (const turn of turns.values())
      messages.push({
        role: "user",
        content: turn.userText,
        turnId: turn.id,
        at: turn.progress.startedAt,
      });
    return messages.sort((a, b) => a.at - b.at);
  }, [localMessages, turns]);
  function startConversationScope() {
    beforeConversationScope.current = new Set(
      conversation.map((message) => message.turnId ?? message),
    );
  }

  const last = conversation.at(-1)?.turnId;
  const lastTurn = last && turns.get(last);
  const lastStatus =
    lastTurn &&
    ("kind" in lastTurn
      ? `${lastTurn.evaluation?.status}:${lastTurn.suggestions?.status}`
      : lastTurn.status);
  const scrollTarget = conversation.length ? `${conversation.length}:${lastStatus ?? ""}` : "";
  useEffect(() => {
    const container = messagesRef.current;
    if (container && scrollTarget) container.scrollTop = container.scrollHeight;
  }, [scrollTarget]);

  async function startPlanning(text: string, submit: () => Submission) {
    if (!text.trim()) {
      setError("请先填写修改意见。");
      return;
    }
    if (!state?.model) {
      setError("请先选择模型或离线演示。");
      return;
    }
    const targets = readReviewInput(text).pullRequests;
    if (targets.length > 1) {
      setError("请指出这次计划以哪个 PR 为准。");
      return;
    }
    const submission = submit();
    setExecutionReview(false);
    const target = targets[0];
    const url =
      target && (newPlan || !state.plan || !planTargetsPullRequest(state.plan, target))
        ? target
        : null;
    if (state.plan && !url && !newPlan) {
      if (
        state.disclosure &&
        !(await action("planning.dismissPreview", { identity: state.disclosure.identity }))
      ) {
        submission.restore();
        appendMessage("assistant", "无法撤销旧的披露请求，请查看错误并重试。");
        return;
      }
      setTrackingPlan(true);
      const preview = await action("planning.preview", {
        identity: state.plan.identity,
        revision: state.plan.revision,
        instructions: text,
        ...(selectedConflicts.length
          ? {
              resolution: {
                planId: state.plan.plan.id,
                revision: state.plan.revision,
                planIdentity: state.plan.identity,
                conflictIds: selectedConflicts,
              },
            }
          : {}),
      });
      if (preview?.disclosure) {
        setSubmittedPlan({
          submission,
          previewId: preview.disclosure.identity,
          sequence: preview.sequence,
        });
      } else {
        submission.restore();
        appendMessage("assistant", "无法预览计划调整请求，请查看错误并重试；当前计划仍保留。");
      }
      return;
    }
    if (url || newPlan) startConversationScope();
    if (url) {
      appendMessage("assistant", "正在读取这个公开 PR，作为讨论修改方案的依据。");
    }
    const id = crypto.randomUUID();
    const evaluation = state.evaluation.report;
    const hasEvaluation =
      !newPlan &&
      (/(?:按|根据|基于|结合|参考).{0,12}(?:评价|评审|修改建议)/.test(text) ||
        /(?:based on|use) (?:the |this )?(?:review|findings)/i.test(text)) &&
      !!evaluation?.id &&
      !!evaluation.sourceIdentity &&
      ["completed", "partial"].includes(state.evaluation.status);
    const history = conversation
      .filter(
        (message) =>
          message.role === "user" &&
          !beforeConversationScope.current.has(message.turnId ?? message),
      )
      .flatMap(({ role, content, turnId }): ChatMessage[] => {
        const turn = turnId && turns.get(turnId);
        const reply = turn && "reply" in turn && turn.status === "completed" && turn.reply;
        return reply
          ? [
              { role, content },
              { role: "assistant", content: reply },
            ]
          : [{ role, content }];
      });
    const conversationContext =
      !newPlan &&
      /(?:刚才|前面|上述|这段对话|之前讨论|earlier discussion|above)/i.test(text) &&
      history.length
        ? JSON.stringify(history)
        : "";
    const preparation = url ? beginTask("planning", id) : null;
    if (url && !preparation) {
      submission.restore();
      return;
    }
    const created =
      url && preparation
        ? await action("planning.fromPullRequest", { id, text, url }, preparation)
        : hasEvaluation
          ? await action("planning.fromEvaluation", {
              id,
              text,
              evaluationId: evaluation.id,
              sourceIdentity: evaluation.sourceIdentity,
              ...(conversationContext ? { conversation: conversationContext } : {}),
            })
          : await action("planning.create", {
              id,
              inputs: {
                task: {
                  schema: "lorelum.judge.task-contract/v1",
                  id: `task-${id}`,
                  taskClass: "code",
                  text,
                },
                sources: [
                  {
                    id: "request",
                    kind: "user",
                    locator: "local-user",
                    version: "1",
                    content: text,
                    status: "available",
                  },
                  ...(conversationContext
                    ? [
                        {
                          id: "conversation",
                          kind: "reference" as const,
                          locator: "visible-conversation",
                          version: "1",
                          content: conversationContext,
                          status: "available" as const,
                        },
                      ]
                    : []),
                ],
              },
            });
    if (preparation) finishTask(preparation);
    if (preparation?.stopRequested) {
      submission.restore();
      return;
    }
    if (created?.planningSessionIdentity) {
      setNewPlan(false);
      setTrackingPlan(true);
      const preview = await action("planning.preview", {
        identity: created.planningSessionIdentity,
      });
      if (preview?.disclosure) {
        setSubmittedPlan({
          submission,
          previewId: preview.disclosure.identity,
          sequence: preview.sequence,
        });
      } else {
        submission.restore();
        appendMessage("assistant", "无法预览规划请求，请查看错误并重试。");
      }
    } else {
      submission.restore();
      appendMessage(
        "assistant",
        url
          ? "读取公开 PR 或创建计划失败，请查看错误并重试。"
          : "无法创建修改计划，请查看错误并重试。",
      );
    }
  }

  async function consentAndGeneratePlan() {
    const pending = state?.disclosure;
    if (!pending) return;
    const request = JSON.stringify(pending.request);
    const click = beginDisclosure("planning", pending.identity);
    if (!click) return;
    const { task, approval } = click;
    const submission =
      submittedPlan?.previewId === pending.identity ? submittedPlan.submission : null;
    setSubmittedPlan(null);
    try {
      const authorized = await action("planning.authorize", approval, task);
      if (!authorized) {
        submission?.restore();
        return;
      }
      if (
        !authorized.disclosure?.authorized ||
        authorized.disclosure.identity !== pending.identity ||
        JSON.stringify(authorized.disclosure.request) !== request
      ) {
        setError("披露已变化，请重新预览并授权。");
        submission?.restore();
        return;
      }
      if (task.stopRequested) {
        await action("planning.dismissPreview", approval);
        submission?.restore();
        return;
      }
      const generated = await action("planning.generate", approval, task);
      if (!generated) submission?.restore();
    } finally {
      finishTask(task);
    }
  }

  const proposal = state?.execution.proposal;
  useEffect(() => {
    if (!submittedReview) return;
    const turn = state?.reviewTurns.find((item) => item.id === submittedReview.id);
    if (!turn || turn.progress.endedAt === undefined) return;
    if (
      [turn.evaluation, turn.suggestions].some(
        (result) => result?.status === "cancelled" || result?.status === "failed",
      )
    )
      submittedReview.restore();
    setSubmittedReview(null);
  }, [submittedReview, state?.reviewTurns]);

  useEffect(() => {
    if (!(trackingPlan || planningMode) || !state?.plan) return;
    const plan = state.plan;
    const key = `${plan.identity}:${plan.revision}`;
    if (seenPlan.current === key) return;
    seenPlan.current = key;
    appendMessage(
      "assistant",
      `第 ${plan.revision} 版 · ${plan.plan.goal}\n${plan.plan.steps.length} 个步骤，${plan.plan.checks.length} 项检查${plan.plan.conflicts.length ? `，${plan.plan.conflicts.length} 个冲突待处理` : ""}${plan.plan.missing.length ? `，${plan.plan.missing.length} 项待补充` : ""}。`,
      "修改计划",
    );
  }, [state?.plan, trackingPlan, planningMode, appendMessage]);

  async function sendConversation(shortcut?: "suggestions") {
    const text = shortcut ? "生成修改建议" : conversationInput.trim();
    if (!canSubmit() || !text || !state) return;
    const submit = (turnId?: string) => {
      // The host supplies accepted chat/review prompts, replies and their retention boundary.
      if (!turnId) appendMessage("user", text);
      return clearSubmittedDraft(draft, setDraft);
    };
    if (planningMode) {
      await startPlanning(text, submit);
      return;
    }
    const input =
      wholeSnippet && !shortcut
        ? {
            snippet: conversationInput,
            request: "",
            pullRequests: [],
            includeSuggestions: false,
            unclosedFence: false,
          }
        : readReviewInput(shortcut ? text : conversationInput);
    const { request, snippet, pullRequests, includeSuggestions } = input;
    if (input.unclosedFence) {
      setError("代码块未关闭，请补上结尾的围栏。");
      return;
    }
    if (pullRequests.length > 1 || (pullRequests.length && snippet !== null)) {
      setError("每次只能评价一个来源，请只保留一个 PR 链接或代码。");
      return;
    }
    if (snippet !== null && !snippet.trim()) {
      setError("代码块是空的，请粘贴代码或提供公开 GitHub PR 链接。");
      return;
    }

    const url = pullRequests[0];
    let review:
      | {
          kind: "evaluation";
          payload: Pick<
            ActionPayloads["evaluation.start"],
            "target" | "request" | "includeSuggestions"
          >;
        }
      | {
          kind: "suggestions";
          payload: Pick<ActionPayloads["suggestions.start"], "evaluationIdentity">;
        }
      | undefined;
    if (url || snippet !== null) {
      review = {
        kind: "evaluation",
        payload: {
          target: url ?? { kind: "snippet", text: snippet! },
          ...(request ? { request } : {}),
          ...(includeSuggestions ? { includeSuggestions: true } : {}),
        },
      };
    } else if (includeSuggestions) {
      const evaluationIdentity = state.evaluation.identity;
      if (!evaluationIdentity || !["completed", "partial"].includes(state.evaluation.status)) {
        setError("请先贴上代码或公开 GitHub PR 链接，评价后才能给出修改建议。");
        return;
      }
      review = { kind: "suggestions", payload: { evaluationIdentity } };
    }

    if (state.model?.mode !== "configured" || !state.model.selectionId) {
      setError("请先在模型设置中选择模型。");
      return;
    }
    const { selectionId } = state.model;
    const turnId = crypto.randomUUID();
    if (!review) {
      await connection.sendChat(
        {
          turnId,
          selectionId,
          messages: [{ role: "user", content: text }],
          includeRetainedContext: true,
        },
        () => submit(turnId),
      );
      return;
    }

    const task = beginTask("review", turnId);
    if (!task) return;
    const submission = submit(turnId);
    const common = { turnId, selectionId, userText: text };
    try {
      const started =
        review.kind === "evaluation"
          ? await action("evaluation.start", { ...common, ...review.payload }, task)
          : await action("suggestions.start", { ...common, ...review.payload }, task);
      if (started) {
        task.observe(started.activeRuns.review);
        if (review.kind === "evaluation") startConversationScope();
        setSubmittedReview({ ...submission, id: turnId });
      } else {
        submission.restore();
      }
    } finally {
      finishTask(task);
    }
  }

  const stop = connection.stopTask;
  const stopTask = useCallback(async () => {
    if ((await stop()) === "planning") appendMessage("assistant", "已停止规划。");
  }, [stop, appendMessage]);
  useEffect(() => {
    if (!stopAction) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
      )
        return;
      event.preventDefault();
      void stopTask();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stopAction, stopTask]);
  const planning = stopAction === "planning";
  const canSend = canStart && !!conversationInput.trim();

  return (
    <LumenProvider>
      <div className="shell">
        <header className="hero">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              L
            </div>
            <div>
              <h1>Lorelum Judge</h1>
              <span className="brand-subtitle">本地工作区</span>
            </div>
          </div>
          <span className="state" data-active={hostRunning}>
            <span className="state-dot" />
            {state ? (hostRunning ? "任务运行中" : "就绪") : "正在连接"}
          </span>
          <aside aria-label="工作区设置">
            <Button size="sm" variant="flat" onClick={() => setSettings("model")}>
              模型设置
            </Button>
            <ModelSettings
              connection={connection}
              open={settings === "model"}
              onClose={() => setSettings(null)}
              onOfflineSelected={(path) => executionForm.current?.selectOfflineTarget(path)}
            />
            {planningMode && executionReview && state?.workspace && (
              <Button size="sm" variant="flat" onClick={() => setSettings("project")}>
                项目设置
              </Button>
            )}
            <ProjectSettings
              connection={connection}
              available={planningMode}
              open={settings === "project"}
              onClose={() => {
                setSettings(null);
                if (!state?.workspace) setExecutionReview(false);
              }}
              onDiscovered={() => executionForm.current?.clearProjectPaths()}
            />
          </aside>
        </header>
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        <main>
          <Card className="section conversation">
            <div className="conversation-heading">
              <div className="conversation-mode">
                <Button
                  size="sm"
                  aria-pressed={!planningMode}
                  variant={planningMode ? "flat" : "solid"}
                  onClick={() => setPlanningMode(false)}
                >
                  对话
                </Button>
                <Button
                  size="sm"
                  aria-pressed={planningMode}
                  variant={planningMode ? "solid" : "flat"}
                  onClick={() => setPlanningMode(true)}
                >
                  修改计划与执行
                </Button>
              </div>
              {planningMode && state?.plan && (
                <Button
                  size="sm"
                  variant="flat"
                  aria-pressed={newPlan}
                  disabled={requestPending || planning}
                  onClick={() => setNewPlan((selected) => !selected)}
                >
                  {newPlan ? "取消新计划" : "新计划"}
                </Button>
              )}
            </div>
            {planningMode && !newPlan && !!selectedConflicts.length && (
              <p className="muted">
                已选 {selectedConflicts.length} 个冲突。在输入框写明处理意见后可预览本次修订。
              </p>
            )}
            {!state?.model && <p className="notice model-notice">请先在模型设置中选择模型。</p>}
            <div
              className={`messages${conversation.length ? " has-messages" : ""}`}
              aria-live="polite"
              ref={messagesRef}
            >
              {conversation.length === 0 && (
                <div className="empty-chat">
                  <h3>{planningMode ? "想怎么改？" : "有什么可以帮你？"}</h3>
                </div>
              )}
              {conversation.map((message, index) => {
                const turn = message.turnId && turns.get(message.turnId);
                if (message.turnId && !turn) return null;
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: Local notices have no turn state.
                  <div key={message.turnId ?? index}>
                    <Message
                      from={
                        message.role === "assistant" && !message.label ? "system" : message.role
                      }
                      className={`chat-message ${message.role}`}
                    >
                      <Message.Header className="message-label">
                        {message.role === "user" ? "你" : (message.label ?? "界面提示")}
                      </Message.Header>
                      <Message.Content
                        variant={message.role === "user" ? "bubble" : "plain"}
                        className="message-content"
                      >
                        {message.content}
                      </Message.Content>
                      {message.role === "assistant" && message.label && (
                        <Message.Actions>
                          <Message.Copy value={message.content} />
                        </Message.Actions>
                      )}
                    </Message>
                    {turn &&
                      ("kind" in turn ? (
                        <ReviewResults turn={turn} now={progressNow} />
                      ) : (
                        <ChatResult turn={turn} now={progressNow} />
                      ))}
                  </div>
                );
              })}
            </div>
            {planningMode && (state?.disclosure || state?.plan || planning) && (
              <Card className="section workflow-card">
                {planning && (
                  <p role="status" className="muted">
                    正在生成计划，请稍候…
                  </p>
                )}
                {state?.disclosure && (
                  <>
                    <h3>{state.plan ? "修订计划" : "拟定计划"}</h3>
                    <p className="muted">
                      {state.disclosure.mode === "offline"
                        ? "使用离线演示，不向外发送内容。"
                        : `将把这次意见和相关资料发送给 ${state.disclosure.recipient}。这一步只生成计划，不修改代码。`}
                    </p>
                    <details>
                      <summary>查看本次发送的完整内容</summary>
                      <DisclosureView value={state.disclosure.request} />
                    </details>
                    <Button disabled={!canStart} onClick={() => void consentAndGeneratePlan()}>
                      {state.plan ? "发送意见并修订计划" : "发送意见并拟定计划"}
                    </Button>
                    <Button
                      variant="flat"
                      disabled={requestPending || planning}
                      onClick={() =>
                        void action("planning.dismissPreview", {
                          identity: state.disclosure!.identity,
                        })
                      }
                    >
                      取消本次预览
                    </Button>
                  </>
                )}
                {state?.plan && (
                  <>
                    <p className="muted">
                      第 {state.plan.revision} 版 ·{" "}
                      {state.plan.status === "draft"
                        ? "待你决定"
                        : state.plan.eligible
                          ? "已确认"
                          : "已失效或撤回"}
                    </p>
                    <details>
                      <summary>查看范围、完成标准与修改步骤</summary>
                      <pre className="result-text">{portablePlan(state.plan)}</pre>
                    </details>
                    <details>
                      <summary>查看带来源与标识的计划记录</summary>
                      <pre className="data">{pretty(state.plan)}</pre>
                    </details>
                    {!!state.plan.plan.conflicts.length && (
                      <fieldset
                        disabled={requestPending || planning || !!state.disclosure || newPlan}
                      >
                        <legend>选择本次要处理的冲突</legend>
                        {state.plan.plan.conflicts.map((item) => (
                          <label key={item.id} className="check">
                            <input
                              type="checkbox"
                              checked={selectedConflicts.includes(item.id)}
                              onChange={(event) =>
                                setResolution({
                                  identity: state.plan!.identity,
                                  revision: state.plan!.revision,
                                  ids: event.target.checked
                                    ? [...selectedConflicts, item.id]
                                    : selectedConflicts.filter((id) => id !== item.id),
                                })
                              }
                            />
                            <span>
                              {item.description}
                              <small> · 来源 {item.sourceIds.join("、")}</small>
                            </span>
                          </label>
                        ))}
                      </fieldset>
                    )}
                    <div className="row">
                      <CopyReportText text={portablePlan(state.plan)} label="复制计划" />
                      <Button
                        onClick={async () => {
                          const confirmed = await action("planning.confirm", {
                            identity: state.plan!.identity,
                            revision: state.plan!.revision,
                          });
                          if (confirmed?.plan?.eligible)
                            appendMessage(
                              "assistant",
                              "计划已确认。还没有改动代码；可以继续审核执行，也可以回复修改意见。",
                            );
                        }}
                        disabled={
                          requestPending ||
                          planning ||
                          !!state.disclosure ||
                          !!state.plan.plan.conflicts.length ||
                          state.plan.status !== "draft"
                        }
                      >
                        同意此计划
                      </Button>
                      <Button
                        variant="flat"
                        color="danger"
                        onClick={async () => {
                          const rejected = await action("planning.reject", {
                            identity: state.plan!.identity,
                            revision: state.plan!.revision,
                          });
                          if (rejected) {
                            setExecutionReview(false);
                            appendMessage(
                              "assistant",
                              "这版不执行。直接回复你不同意的地方，我会按你的意见调整。",
                            );
                          }
                        }}
                        disabled={requestPending}
                      >
                        {state.plan.eligible ? "撤回同意" : "拒绝此计划"}
                      </Button>
                    </div>
                    {state.plan.eligible && !state.disclosure && (
                      <Button
                        onClick={() => {
                          setExecutionReview(true);
                          if (!state.workspace) setSettings("project");
                        }}
                      >
                        在此执行
                      </Button>
                    )}
                  </>
                )}
              </Card>
            )}
            <ExecutionPermissions
              ref={executionForm}
              visible={planningMode && executionReview}
              connection={connection}
            />
            {(state?.executionDisclosure ||
              (planningMode && (proposal || state?.execution.result))) && (
              <Card className="section workflow-card">
                <h2>{state?.executionDisclosure ? "审核本次模型请求" : `实时执行 · ${stream}`}</h2>
                {planningMode && (
                  <p className="muted">
                    状态：{state?.execution.status ?? "未知"}
                    。断线期间事件不回放；下方仅展示本次连接观察到的事件。
                  </p>
                )}
                {state?.executionDisclosure && (
                  <div className="chat-disclosure">
                    <p className="muted">
                      接收方：{state.executionDisclosure.recipient}
                      。以下是本次请求的完整消息与配置；每次发送均须单独同意。
                    </p>
                    <DisclosureView value={state.executionDisclosure.request} />
                    <div className="row">
                      <Button
                        disabled={requestPending}
                        onClick={() =>
                          void action("execution.disclosure.allow", {
                            identity: state.executionDisclosure!.identity,
                          })
                        }
                      >
                        同意本次发送
                      </Button>
                      <Button
                        variant="flat"
                        color="danger"
                        disabled={requestPending}
                        onClick={() =>
                          void action("execution.disclosure.deny", {
                            identity: state.executionDisclosure!.identity,
                          })
                        }
                      >
                        拒绝本次发送
                      </Button>
                    </div>
                  </div>
                )}
                {events.length > 0 && (
                  <p className="muted">
                    最近事件：{events[events.length - 1]?.stage} ·{" "}
                    {events[events.length - 1]?.status} {events[events.length - 1]?.reason ?? ""}
                  </p>
                )}
                <details>
                  <summary>查看实时事件及动作详情</summary>
                  <pre className="data">
                    {pretty({ events, actions: state?.execution.actions ?? [] })}
                  </pre>
                </details>
              </Card>
            )}
            {state?.execution.result && (
              <Card className="section workflow-card">
                <h2>独立检查与评审报告</h2>
                <p className="muted">执行结果身份：{state.execution.result.identity}</p>
                <p className="muted">
                  候选副本：{state?.execution.result?.workspaceRoot ?? "尚未创建或不可用"}
                </p>
                <p className="muted">
                  候选内容身份：
                  {state?.execution.result?.evidence?.candidateIdentity ?? "未知或尚未冻结"}
                </p>
                <p className="muted">
                  停止状态：{state?.execution.result?.status ?? "未执行"} · 原因：
                  {state?.execution.result?.reason ?? "无或未知"}
                </p>
                <h3>独立检查</h3>
                {state.execution.result.evidence?.checks.length ? (
                  <ul>
                    {state.execution.result.evidence.checks.map((check) => (
                      <li key={check.spec.id}>
                        {check.spec.id}：
                        {check.result.status === "passed"
                          ? "通过"
                          : check.result.status === "failed"
                            ? "失败"
                            : check.result.status}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>未执行或不可用</p>
                )}
                <h3>评审结果</h3>
                <p>
                  评审：
                  {
                    executionReviewStatuses[
                      state.execution.result.evidence?.reviewStatus ?? "unavailable"
                    ]
                  }
                  ；质量结论：
                  {state.execution.result.report?.quality === "unknown"
                    ? "未知（不能据此强制通过）"
                    : (state.execution.result.report?.quality ?? "未知")}
                </p>
                <details>
                  <summary>查看检查与评审证据</summary>
                  <pre className="data">{pretty(state.execution.result.evidence)}</pre>
                </details>
                <h3>原始现场与候选差异</h3>
                <p className="muted">
                  {state?.execution.result?.report?.diff !== null &&
                  state?.execution.result?.report?.diff !== undefined
                    ? "已获准在本地显示差异；未因此扩大模型披露。"
                    : (state?.execution.result?.report?.diffUnavailable ?? "差异尚不可用")}
                </p>
                {state?.execution.diffAvailable && !state.execution.diffRevealed && (
                  <Button
                    variant="flat"
                    onClick={() =>
                      void action("report.reveal", {
                        identity: state.execution.result!.identity,
                        allowFullCandidateDiff: true,
                      })
                    }
                  >
                    允许本地显示完整差异
                  </Button>
                )}
                <pre className="data">{state?.execution.result?.report?.diff ?? "未显示"}</pre>
              </Card>
            )}
            <div className="composer">
              <PromptInput
                variant="flat"
                className="prompt-surface"
                submitDisabled={!canSend}
                onSubmit={() => void sendConversation()}
              >
                <label className="prompt-label" htmlFor="conversation-message">
                  消息
                </label>
                <PromptInput.Textarea
                  id="conversation-message"
                  aria-label="消息"
                  value={conversationInput}
                  onChange={(event) => setDraft({ text: event.target.value })}
                  placeholder={
                    planningMode
                      ? newPlan
                        ? "描述新计划的目标"
                        : state?.plan
                          ? "继续聊聊这份计划"
                          : "描述目标，也可以贴上代码、讨论或 PR"
                      : "例如：评价这段代码，并给出修改建议"
                  }
                />
                {!planningMode && (
                  <details>
                    <summary>代码输入选项</summary>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={wholeSnippet}
                        onChange={(event) => setWholeSnippet(event.target.checked)}
                      />
                      整条消息是代码材料
                    </label>
                  </details>
                )}
                <div className="composer-actions">
                  <div className="composer-recipient">
                    <strong>接收方：</strong>
                    {state?.model?.mode === "offline"
                      ? "离线演示（不会发送到外部）"
                      : (state?.model?.recipient ?? "尚未配置")}
                  </div>
                  {!planningMode &&
                    canStart &&
                    !conversationInput &&
                    state?.evaluation.identity && (
                      <Button
                        type="button"
                        size="sm"
                        variant="flat"
                        onClick={() => void sendConversation("suggestions")}
                      >
                        生成修改建议
                      </Button>
                    )}
                  {stopAction ? (
                    <div className="task-control">
                      <Button
                        type="button"
                        size="sm"
                        variant="flat"
                        color="danger"
                        aria-keyshortcuts="Escape"
                        disabled={stopping}
                        onClick={() => void stopTask()}
                      >
                        {stopping ? "正在停止…" : "停止"}
                      </Button>
                      <kbd>Esc</kbd>
                    </div>
                  ) : (
                    <PromptInput.Submit
                      aria-label={planningMode ? "提交计划意见" : "发送"}
                      size="sm"
                    >
                      {planningMode ? "提交计划意见" : "发送"}
                    </PromptInput.Submit>
                  )}
                </div>
              </PromptInput>
            </div>
          </Card>
        </main>
      </div>
    </LumenProvider>
  );
}

const element = document.getElementById("root");
if (!element) throw new Error("Missing application root");
createRoot(element).render(<App />);
