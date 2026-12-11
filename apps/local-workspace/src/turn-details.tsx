import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import { Button } from "@lorelum/lumen-ui/components/button";
import { useState } from "react";
import { modelFailureReasonMessage } from "./model-failure-reasons.js";
import type { ReviewTrace } from "./review-trace.js";
import type { ReviewProgress } from "./workspace-contract.js";

export function CopyReportText({ text, label }: { text: string; label: string }) {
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

export function ReportDetails({
  text,
  title,
  copyLabel,
}: {
  text: string | (() => string);
  title: string;
  copyLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const displayed = open ? (typeof text === "function" ? text() : text) : null;
  return (
    <details className="result-panel" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {displayed !== null && (
        <>
          <CopyReportText text={displayed} label={copyLabel} />
          <p className="result-text">{displayed}</p>
        </>
      )}
    </details>
  );
}

const traceStages = {
  source: "读取代码",
  preparation: "证据准备",
  formal: "正式评价",
  validation: "结果校验",
  suggestions: "修改建议",
} satisfies Record<ReviewTrace["stage"], string>;
const traceStatuses = {
  running: "上次记录为进行中",
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
} satisfies Record<ReviewTrace["status"], string>;
const traceClock = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

function traceText(trace: ReviewTrace, report?: CodeEvaluationReport | null): string {
  const time = (at: number | undefined) =>
    at === undefined
      ? "未记录"
      : `${traceClock.format(at)}（距本轮开始 ${((at - trace.startedAt) / 1000).toFixed(3)} 秒）`;
  const rows = [
    `诊断 ID：${trace.id}`,
    `本轮状态：${traceStatuses[trace.status]}`,
    `开始：${time(trace.startedAt)}`,
    `最后更新：${time(trace.updatedAt)}`,
    `最后到达：${traceStages[trace.stage]}`,
    `请求次数：GitHub ${trace.githubRequests}，模型 ${trace.modelRequests}`,
  ];
  if (trace.failureCode) rows.push(`错误类型：${trace.failureCode}`);
  if (trace.validationPath) rows.push(`校验路径：${trace.validationPath}`);
  if (trace.journalUnavailable) rows.push("诊断日志不可用：本轮记录未能写入本地日志。");
  if (report) {
    rows.push(`固定来源身份：${report.sourceIdentity}`);
    for (const [index, attempt] of (report.execution?.attempts ?? []).entries()) {
      if (!attempt.evidenceBundle) continue;
      const items = attempt.evidenceBundle.items;
      let rendered = 0;
      let truncated = 0;
      for (const item of items) {
        if (item.render?.state === "rendered") rendered++;
        else if (item.render?.state === "truncated") truncated++;
      }
      rows.push(
        `第 ${index + 1} 次正式评价的证据：共 ${items.length} 项，其中已投影 ${rendered} 项、部分投影 ${truncated} 项。`,
      );
    }
  }
  for (const [index, call] of trace.calls.entries()) {
    rows.push(
      "",
      `模型调用 ${index + 1} · ${traceStages[call.stage]}`,
      `请求开始：${time(call.startedAt)}`,
      `响应头：${time(call.headersAt)}${call.httpStatus === undefined ? "" : ` · HTTP ${call.httpStatus}`}${call.format ? ` · ${call.format}` : ""}`,
      `首段公开文本：${time(call.firstTextAt)}`,
      `调用结束：${time(call.finishedAt)}`,
    );
    if (call.failureCode) rows.push(`调用错误类型：${call.failureCode}`);
    if (call.retryAfterSeconds !== undefined)
      rows.push(`上游建议在 ${call.retryAfterSeconds} 秒后重试。`);
    if (call.reason) rows.push(`原因：${modelFailureReasonMessage(call.reason) ?? call.reason}`);
    if (call.upstreamCode) rows.push(`上游错误码：${call.upstreamCode}`);
    if (call.inputChars !== undefined) rows.push(`请求消息：${call.inputChars} 字符`);
    if (call.finishReason) rows.push(`模型结束原因：${call.finishReason}`);
    if (call.requestId) rows.push(`请求 ID：${call.requestId}`);
  }
  return rows.join("\n");
}

export function TurnDiagnostic({
  trace,
  report,
}: {
  trace: ReviewTrace;
  report?: CodeEvaluationReport | null | undefined;
}) {
  return (
    <ReportDetails
      title="本轮诊断"
      copyLabel="复制本轮诊断"
      text={() => traceText(trace, report)}
    />
  );
}

export function TurnActivity({ progress, now }: { progress: ReviewProgress; now: number }) {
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
        {progress.endedAt === undefined && "上次确认："}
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
                        running: "上次确认进行中",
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
