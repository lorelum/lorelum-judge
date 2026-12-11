import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { useEffect, useRef, useState } from "react";
import type { ConversationHistory } from "./chat-view.js";
import { DisclosureView, pretty } from "./disclosure-view.js";
import { parsePullRequestUrl, readReviewInput } from "./review-input.js";
import { CopyReportText } from "./turn-details.js";
import type { Submission, WorkspaceConnectionView } from "./workspace-connection.js";
import type { Plan } from "./workspace-contract.js";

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

function planTargetsPullRequest(plan: Plan, target: string): boolean {
  return plan.plan.sources.some((source) => {
    if (source.kind !== "reference") return false;
    if (source.id === "pull-request") return parsePullRequestUrl(source.locator)?.url === target;
    if (source.id !== "evaluation" || !source.locator.startsWith("evaluation:")) return false;
    try {
      const report = JSON.parse(source.content) as Pick<CodeEvaluationReport, "source">;
      return report.source.comparisons.some(
        (comparison) =>
          comparison.kind === "pull:merge-base" &&
          parsePullRequestUrl(comparison.source)?.url === target,
      );
    } catch {
      return false;
    }
  });
}

interface ConflictResolution {
  identity: string;
  revision: number;
  ids: string[];
}

interface Planning {
  newPlan: boolean;
  toggleNewPlan(): void;
  selectedConflicts: string[];
  setResolution(resolution: ConflictResolution): void;
  startPlanning(text: string, submit: () => Submission): Promise<void>;
  consentAndGeneratePlan(): Promise<void>;
  placeholder: string;
}

export function usePlanning(
  connection: WorkspaceConnectionView,
  planningMode: boolean,
  { appendMessage, startConversationScope, scopedHistory }: ConversationHistory,
  onExecutionReview: (visible: boolean) => void,
): Planning {
  const { state, setError, action, beginTask, beginDisclosure, finishTask } = connection;
  const [submittedPlan, setSubmittedPlan] = useState<{
    submission: Submission;
    previewId: string;
    sequence: number;
  } | null>(null);
  const [resolution, setResolution] = useState<ConflictResolution | null>(null);
  const selectedConflicts =
    resolution &&
    resolution.identity === state?.plan?.identity &&
    resolution.revision === state?.plan?.revision
      ? resolution.ids
      : [];
  const [trackingPlan, setTrackingPlan] = useState(false);
  const seenPlan = useRef("");
  const [newPlan, setNewPlan] = useState(false);
  useEffect(() => {
    if (!submittedPlan || !state || state.sequence < submittedPlan.sequence) return;
    if (connection.connectionIssue) submittedPlan.submission.restore();
    if (state.disclosure?.identity !== submittedPlan.previewId) {
      submittedPlan.submission.restore();
      setSubmittedPlan(null);
    }
  }, [submittedPlan, state, connection.connectionIssue]);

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
    onExecutionReview(false);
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
    const { reportId, sourceIdentity } = state.evaluation ?? {};
    const hasEvaluation =
      !newPlan &&
      (/(?:按|根据|基于|结合|参考).{0,12}(?:评价|评审|修改建议)/.test(text) ||
        /(?:based on|use) (?:the |this )?(?:review|findings)/i.test(text)) &&
      !!reportId &&
      !!sourceIdentity &&
      (state.evaluation?.status === "completed" || state.evaluation?.status === "partial");
    const history =
      !newPlan && /(?:刚才|前面|上述|这段对话|之前讨论|earlier discussion|above)/i.test(text)
        ? scopedHistory()
        : [];
    const conversationContext = history.length ? JSON.stringify(history) : "";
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
              evaluationId: reportId,
              sourceIdentity,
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

  const placeholder = newPlan
    ? "描述新计划的目标"
    : state?.plan
      ? "继续聊聊这份计划"
      : "描述目标，也可以贴上代码、讨论或 PR";
  return {
    newPlan,
    toggleNewPlan: () => setNewPlan((selected) => !selected),
    selectedConflicts,
    setResolution,
    startPlanning,
    consentAndGeneratePlan,
    placeholder,
  };
}

export function NewPlanButton({
  connection,
  planning,
}: {
  connection: WorkspaceConnectionView;
  planning: Planning;
}) {
  if (!connection.state?.plan) return null;
  return (
    <Button
      size="sm"
      variant="flat"
      aria-pressed={planning.newPlan}
      disabled={connection.requestPending || connection.stopAction === "planning"}
      onClick={planning.toggleNewPlan}
    >
      {planning.newPlan ? "取消新计划" : "新计划"}
    </Button>
  );
}

export function SelectedConflictsHint({ planning }: { planning: Planning }) {
  if (planning.newPlan || !planning.selectedConflicts.length) return null;
  return (
    <p className="muted">
      已选 {planning.selectedConflicts.length} 个冲突。在输入框写明处理意见后可预览本次修订。
    </p>
  );
}

export function PlanningView({
  connection,
  controls,
  appendMessage,
  onExecutionReview,
}: {
  connection: WorkspaceConnectionView;
  controls: Planning;
  appendMessage: ConversationHistory["appendMessage"];
  onExecutionReview: (visible: boolean) => void;
}) {
  const { state, action, canStart, requestPending, stopAction } = connection;
  const { newPlan, selectedConflicts, setResolution, consentAndGeneratePlan } = controls;
  const planning = stopAction === "planning";
  const plan = state?.plan;
  const disclosure = state?.disclosure;
  if (!disclosure && !plan && !planning) return null;
  return (
    <Card className="section workflow-card">
      {planning && (
        <p role="status" className="muted">
          正在生成计划，请稍候…
        </p>
      )}
      {disclosure && (
        <>
          <h3>{plan ? "修订计划" : "拟定计划"}</h3>
          <p className="muted">
            {disclosure.mode === "offline"
              ? "使用离线演示，不向外发送内容。"
              : `将把这次意见和相关资料发送给 ${disclosure.recipient}。这一步只生成计划，不修改代码。`}
          </p>
          <details>
            <summary>查看本次发送的完整内容</summary>
            <DisclosureView value={disclosure.request} />
          </details>
          <Button disabled={!canStart} onClick={() => void consentAndGeneratePlan()}>
            {plan ? "发送意见并修订计划" : "发送意见并拟定计划"}
          </Button>
          <Button
            variant="flat"
            disabled={requestPending || planning}
            onClick={() =>
              void action("planning.dismissPreview", {
                identity: disclosure.identity,
              })
            }
          >
            取消本次预览
          </Button>
        </>
      )}
      {plan && (
        <>
          <p className="muted">
            第 {plan.revision} 版 ·{" "}
            {plan.status === "draft" ? "待你决定" : plan.eligible ? "已确认" : "已失效或撤回"}
          </p>
          <details>
            <summary>查看范围、完成标准与修改步骤</summary>
            <pre className="result-text">{portablePlan(plan)}</pre>
          </details>
          <details>
            <summary>查看带来源与标识的计划记录</summary>
            <pre className="data">{pretty(plan)}</pre>
          </details>
          {!!plan.plan.conflicts.length && (
            <fieldset disabled={requestPending || planning || !!disclosure || newPlan}>
              <legend>选择本次要处理的冲突</legend>
              {plan.plan.conflicts.map((item) => (
                <label key={item.id} className="check">
                  <input
                    type="checkbox"
                    checked={selectedConflicts.includes(item.id)}
                    onChange={(event) =>
                      setResolution({
                        identity: plan.identity,
                        revision: plan.revision,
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
            <CopyReportText text={portablePlan(plan)} label="复制计划" />
            <Button
              onClick={async () => {
                const confirmed = await action("planning.confirm", {
                  identity: plan.identity,
                  revision: plan.revision,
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
                !!disclosure ||
                !!plan.plan.conflicts.length ||
                plan.status !== "draft"
              }
            >
              同意此计划
            </Button>
            <Button
              variant="flat"
              color="danger"
              onClick={async () => {
                const rejected = await action("planning.reject", {
                  identity: plan.identity,
                  revision: plan.revision,
                });
                if (rejected) {
                  onExecutionReview(false);
                  appendMessage(
                    "assistant",
                    "这版不执行。直接回复你不同意的地方，我会按你的意见调整。",
                  );
                }
              }}
              disabled={requestPending}
            >
              {plan.eligible ? "撤回同意" : "拒绝此计划"}
            </Button>
          </div>
          {plan.eligible && !disclosure && (
            <Button onClick={() => onExecutionReview(true)}>在此执行</Button>
          )}
        </>
      )}
    </Card>
  );
}
