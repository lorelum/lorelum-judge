import type { CodeEvaluationReport, CodeSuggestionReport } from "@lorelum/judge-protocol";
import { Button } from "@lorelum/lumen-ui/components/button";
import { Card } from "@lorelum/lumen-ui/components/card";
import { Input } from "@lorelum/lumen-ui/components/input";
import { Textarea } from "@lorelum/lumen-ui/components/textarea";
import { Message } from "@lorelum/lumen-ui/pro/message";
import { PromptInput } from "@lorelum/lumen-ui/pro/prompt-input";
import { LumenProvider } from "@lorelum/lumen-ui/themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { readEvaluation } from "./evaluation-reading.js";
import "./style.css";

type Candidate = {
  path: string;
  origin: string;
  status: string;
  exclusionReason: string | null;
  mode: number | null;
  size: number | null;
};
type Plan = {
  identity: string;
  revision: number;
  status: string;
  eligible: boolean;
  acceptanceProposed: boolean;
  plan: {
    id: string;
    goal: string;
    scope: string[];
    sources: { id: string; kind: string; locator: string; content: string }[];
    task: { acceptance: { id: string; text: string; source: { origin: string; ref: string } }[] };
    steps: { id: string; description: string; acceptanceIds: string[] }[];
    checks: { id: string; description: string; acceptanceIds: string[] }[];
    nonGoals: string[];
    missing: string[];
    conflicts: { id: string; description: string; sourceIds: string[] }[];
  };
};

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
type ChatMessage = { role: "user" | "assistant"; content: string };
type ConversationMessage = ChatMessage & {
  label?: string;
  turnId?: string;
};
type AnalysisKind = "evaluation" | "suggestions";
type ReviewTurn = {
  id: string;
  userText: string;
  kind: AnalysisKind;
  progress: NonNullable<WorkspaceState["reviewProgress"]>;
  evaluation: AnalysisResult | null;
  suggestions: AnalysisResult | null;
};
type OrdinaryTurn = {
  id: string;
  userText: string;
  reply: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  progress: ReviewTurn["progress"];
};
type Draft = { text: string };
type Submission = { original: Draft; cleared: Draft };
type AnalysisResult = {
  status: "idle" | "running" | "completed" | "partial" | "failed" | "cancelled";
  report: unknown | null;
  text: string | null;
  issues: unknown | null;
};
const executionReviewStatuses = {
  completed: "已完成",
  partial: "部分完成",
  failed: "失败",
  cancelled: "已取消",
  not_started: "未开始",
  unavailable: "不可用",
};
type WorkspaceState = {
  sessionId: string;
  sequence: number;
  workspace: {
    root: string;
    identity: string;
    gitIdentity: string;
    candidates: Candidate[];
  } | null;
  diagnostics: unknown;
  model: {
    mode: string;
    recipient: string;
    config: { model: string } | null;
    selectionId?: string;
  } | null;
  evaluation: AnalysisResult & { identity: string | null };
  reviewProgress?: {
    startedAt: number;
    githubRequests: number;
    githubPending: number;
    modelRequests: number;
    modelPending: boolean;
    endedAt?: number;
    operations?: {
      id: number;
      kind: "github" | "model";
      label: string;
      startedAt?: number;
      durationMs?: number;
      status: "running" | "completed" | "failed" | "cancelled";
      httpStatus?: number;
    }[];
  } | null;
  reviewTurns: ReviewTurn[];
  chatTurns: OrdinaryTurn[];
  suggestions: AnalysisResult;
  plan: Plan | null;
  planningRunning?: boolean;
  disclosure: {
    identity: string;
    recipient: string;
    mode: string;
    request: unknown;
    authorized: boolean;
  } | null;
  chatDisclosure: {
    identity: string;
    recipient: string;
    mode: string;
    request: { messages: ChatMessage[]; config: unknown };
    authorized: boolean;
  } | null;
  executionDisclosure: {
    identity: string;
    recipient: string;
    request: { messages: unknown; config: unknown };
  } | null;
  chat: { messages: ChatMessage[]; status: string } | null;
  execution: {
    status: string;
    proposal: {
      identity: string;
      permission: {
        readPaths: string[];
        commandReadPaths: string[];
        writePaths: string[];
        writablePaths: string[];
        commands: { executable: string; args: string[]; cwd: string }[];
        disclosures: string[];
        modelRecipient: string;
        limits: unknown;
        expiresAt: number;
      };
    } | null;
    verification: unknown;
    result: {
      status: string;
      reason: string | null;
      workspaceRoot: string | null;
      evidence: {
        candidateIdentity: string;
        checks: { spec: { id: string }; result: { status: string } }[];
        review: unknown;
        reviewStatus: keyof typeof executionReviewStatuses;
        stopReason: string | null;
        completeness: string;
      } | null;
      report: { diff: string | null; diffUnavailable: string | null; quality: string } | null;
    } | null;
    diffAvailable: boolean;
    diffRevealed: boolean;
    actions: unknown[];
  };
};
type ActionResult = { ok: boolean; state: WorkspaceState; error?: { message: string } };
type WorkflowEvent = {
  sequence: number;
  stage: string;
  status: string;
  actionKind: string | null;
  reason: string | null;
};
const clientHeader = { "X-Local-Workspace": "1" };
const lines = (value: string): string[] =>
  value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
const pretty = (value: unknown): string => JSON.stringify(value, null, 2) ?? "未知";
const pullRequestPattern =
  /(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*)\/?(?:[?#/][^\s]*)?/i;

function pullRequestIdentity(url: string): string | undefined {
  const match = pullRequestPattern.exec(url);
  return match?.[0] === url ? match[1]?.toLowerCase() : undefined;
}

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
const connectionTestMessages: ChatMessage[] = [
  { role: "user", content: "连接检查：请回复“连接成功”。" },
];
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

const urlPattern = /\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>()[\]`"'，。；！？、：]+/gi;
const inlineCodePattern = /(`+)([\s\S]*?[^`])\1(?!`)/g;
const suggestionExclusions = [
  /(?:不需要|不必|不用|不要|别|无需)[^\n，。！？；、,.;!?]{0,8}(?:建议|修改意见)/,
  /\b(?:no|without|skip)\s+(?:any\s+)?(?:suggestions?|recommendations?)\b/i,
  /\b(?:don['’]t|do not)\s+(?:suggest\b|(?:offer|give|provide|include|need|want)\s+(?:\w+\s+){0,3}(?:suggestions?|recommendations?))/i,
];
const suggestionRequests = [
  /(?:修改|改进|改善|改良|优化|改动|修复|重构|整改|改写)\s*(?:的\s*)?(?:具体\s*)?(?:建议|意见|方案|方向)/,
  /(?:给|提|提供|想听|需要|有)[^\n，。！？；、,.;!?]{0,8}(?:建议|修改意见)/,
  /(?:怎么|怎样|如何)(?:才能|可以)?(?:改|修|优化|重构)|(?:哪些|什么|哪里|哪儿|有何|有没有)[^\n，。！？；、,.;!?]{0,12}(?:改进|优化|修改)|(?:改进|优化|修改)的地方/,
  /^(?:请\s*)?建议(?:一下)?[呢吗？?。！!]*$/,
  /\b(?:suggest|recommend)\s+(?:\w+\s+){0,3}(?:improvements?|changes?|fixes|ways|edits?|refactors?|optimizations?|what|how)\b/i,
  /\b(?:give|provide|offer|share|include|add|make|generate|list|want|need|with|and|any|your)\s+(?:[\w-]+\s+){0,4}(?:suggestions?|recommendations?)\b/i,
  /\b(?:how|where|ways?)\s+(?:(?:can|could|should|would)\s+\w+\s+|to\s+)(?:improve|fix|refactor|optimi[sz]e|change)\b/i,
  /\bwhat\s+(?:(?:can|could|should|would)\s+\w+\s+(?:improve|fix|refactor|change)|(?:needs?|could use)\s+(?:improvement|changing))\b/i,
  /^(?:(?:code|change|improvement|fix|refactor)\s+)?(?:suggestions?|recommendations?)[?.!\s]*$/i,
];

function wantsSuggestions(request: string): boolean {
  const prose = request.replace(urlPattern, " ").trim();
  return (
    !suggestionExclusions.some((pattern) => pattern.test(prose)) &&
    suggestionRequests.some((pattern) => pattern.test(prose))
  );
}

function startsWithCode(line: string): boolean {
  return /^(?:import\s+(?:[\w*{]|["'])|(?:export\s+)?(?:async\s+)?(?:function|class|interface|const|let|var|def|fn|func|struct|package)\s+[A-Za-z_$]|(?:SELECT|INSERT INTO|CREATE TABLE)\s|(?:public|private)\s+(?:static\s+)?\w+\s+\w+|#!\/|<\/?[A-Za-z][\w-]*[\s/>]|\{(?:\s*$|\s*"[^"]+"\s*:)|\w+(?:\.\w+)*\s*\([^)]*\);)/.test(
    line.trim(),
  );
}

function readReviewInput(text: string) {
  const inputLines = text.trim().split(/\r?\n/);
  const codeStart = inputLines.findIndex(startsWithCode);
  const intro = inputLines.slice(0, codeStart).join("\n").trim();
  if (codeStart >= 0 && !/^\s*(?:```|~~~)/m.test(intro) && !pullRequestPattern.test(intro)) {
    return {
      request: intro,
      pullRequests: [],
      snippet: inputLines.slice(codeStart).join("\n"),
      unclosedFence: false,
      includeSuggestions: wantsSuggestions(intro),
    };
  }
  const prose: string[] = [];
  const snippets: string[] = [];
  let fence: { marker: string; code: string[] } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const closingMarker = line.trim();
      if (
        closingMarker.length >= fence.marker.length &&
        closingMarker[0] === fence.marker[0] &&
        /^(?:`+|~+)$/.test(closingMarker)
      ) {
        snippets.push(fence.code.join("\n"));
        fence = null;
      } else {
        fence.code.push(line);
      }
      continue;
    }
    const openingMarker = /^ {0,3}(`{3,}(?!`)[^`]*|~{3,}.*)$/.exec(line)?.[1];
    const marker = openingMarker?.match(/^(`+|~+)/)?.[0];
    if (marker) {
      fence = { marker, code: [] };
      prose.push("");
    } else {
      prose.push(line);
    }
  }
  const request = prose.join("\n").trim();
  const naturalRequest = request.replace(inlineCodePattern, " ");
  const urls = naturalRequest.match(urlPattern) ?? [];
  const pullRequests = new Set<string>();
  for (const url of urls) {
    const cleanUrl = url.replace(/[.,;:!?]+$/, "");
    const identity = pullRequestIdentity(cleanUrl);
    if (identity) pullRequests.add(identity);
  }
  return {
    request,
    pullRequests: [...pullRequests],
    snippet: snippets.length ? snippets.join("\n\n") : null,
    unclosedFence: !!fence,
    includeSuggestions: wantsSuggestions(naturalRequest),
  };
}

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

function DisclosureView({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span>无</span>;
  if (Array.isArray(value)) {
    return value.length ? (
      <ul>
        {value.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Values have no local state.
          <li key={index}>
            <DisclosureView value={item} />
          </li>
        ))}
      </ul>
    ) : (
      <span>无</span>
    );
  }
  if (typeof value === "object") {
    return (
      <dl className="data-view">
        {Object.entries(value).map(([key, item]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>
              <DisclosureView value={item} />
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return <span className="data-value">{String(value)}</span>;
}

function App() {
  const [snapshot, setSnapshot] = useState<{ state: WorkspaceState; request: number } | null>(null);
  const state = snapshot?.state;
  const nextRequest = useRef(0);
  const applySnapshot = useCallback((state: WorkspaceState, request: number) => {
    setSnapshot((current) => {
      // The token belongs to the bootstrapped session. Concurrent responses can arrive
      // out of order, including progress samples taken between two sequenced events.
      if (
        current &&
        (state.sessionId !== current.state.sessionId ||
          state.sequence < current.state.sequence ||
          (state.sequence === current.state.sequence && request < current.request))
      )
        return current;
      return { state, request };
    });
  }, []);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const [busy, setBusy] = useState(false);
  const [events, setEvents] = useState<WorkflowEvent[]>([]);
  const [stream, setStream] = useState("未连接");
  const [root, setRoot] = useState("");
  const [excluded, setExcluded] = useState("");
  const [planningMode, setPlanningMode] = useState(false);
  const [draft, setDraft] = useState<Draft>({ text: "" });
  const conversationInput = draft.text;
  const [wholeSnippet, setWholeSnippet] = useState(false);
  const [conversation, setConversation] = useState<ConversationMessage[]>([]);
  const messagesRef = useRef<HTMLDivElement>(null);
  const modelDialog = useRef<HTMLDialogElement>(null);
  const projectDialog = useRef<HTMLDialogElement>(null);
  const beforeConversationScope = useRef(new WeakSet<ConversationMessage>());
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
  const [analysisBusy, setAnalysisBusy] = useState<AnalysisKind | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [modelName, setModelName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatGenerating, setChatGenerating] = useState<"ordinary" | "test" | null>(null);
  const [testResult, setTestResult] = useState<{
    selectionId: string | undefined;
    status: "completed" | "failed" | "cancelled";
  } | null>(null);
  const [planningBusy, setPlanningBusy] = useState(false);
  const [newPlan, setNewPlan] = useState(false);
  const [executionReview, setExecutionReview] = useState(false);
  const [offlineTarget, setOfflineTarget] = useState("");
  const [offlineReplacement, setOfflineReplacement] = useState("");
  const [offlineCheck, setOfflineCheck] = useState("独立检查修改后的文件");
  const [readPaths, setReadPaths] = useState("");
  const [writePaths, setWritePaths] = useState("");
  const [writablePaths, setWritablePaths] = useState("");
  const [executable, setExecutable] = useState("");
  const [args, setArgs] = useState("");
  const [cwd, setCwd] = useState(".");
  const [seconds, setSeconds] = useState("120");
  const [commandSeconds, setCommandSeconds] = useState("60");
  const [maxCalls, setMaxCalls] = useState("12");
  const [maxActions, setMaxActions] = useState("12");
  const [maxCommands, setMaxCommands] = useState("4");
  const [maxOutput, setMaxOutput] = useState("100000");
  const [disclosures, setDisclosures] = useState({
    plan: false,
    "file-content": false,
    "command-output": false,
    review: false,
  });
  const [approvals, setApprovals] = useState({
    files: false,
    commands: false,
    disclosure: false,
    limits: false,
  });
  const [proposalInputs, setProposalInputs] = useState<{ identity: string; inputs: string } | null>(
    null,
  );
  const [runRequest, setRunRequest] = useState<string | null>(null);
  const tokenRef = useRef("");
  const refreshSnapshot = useCallback(
    async (signal: AbortSignal) => {
      const request = ++nextRequest.current;
      const response = await fetch("/api/state", {
        headers: { ...clientHeader, "X-CSRF-Token": tokenRef.current },
        signal,
      });
      if (!response.ok) throw new Error("状态不可用");
      const data = (await response.json()) as { state: WorkspaceState };
      if (!signal.aborted) applySnapshot(data.state, request);
    },
    [applySnapshot],
  );
  const [progressNow, setProgressNow] = useState(Date.now);
  const restoreDraft = useCallback((sent: Submission) => {
    setDraft((current) => (current === sent.cleared ? sent.original : current));
  }, []);
  useEffect(() => {
    if (!submittedPlan || !state || state.sequence < submittedPlan.sequence) return;
    if (state.disclosure?.identity !== submittedPlan.previewId) {
      restoreDraft(submittedPlan.submission);
      setSubmittedPlan(null);
    }
  }, [submittedPlan, state, restoreDraft]);
  const chatCancelRequested = useRef(false);
  const planningStopRequested = useRef(false);
  const stopInFlight = useRef(false);
  const [stopping, setStopping] = useState(false);

  const turns = useMemo(() => {
    const ordered = [...(state?.chatTurns ?? []), ...(state?.reviewTurns ?? [])].sort(
      (a, b) => a.progress.startedAt - b.progress.startedAt,
    );
    return new Map(ordered.map((turn) => [turn.id, turn]));
  }, [state?.chatTurns, state?.reviewTurns]);

  useEffect(() => {
    setConversation((messages) => {
      const retained = messages.some((message) => message.turnId && !turns.has(message.turnId))
        ? messages.filter((message) => !message.turnId || turns.has(message.turnId))
        : messages;
      const known = new Set(retained.map((message) => message.turnId));
      const additions: ConversationMessage[] = [];
      for (const turn of turns.values())
        if (!known.has(turn.id))
          additions.push({ role: "user", content: turn.userText, turnId: turn.id });
      return additions.length ? [...retained, ...additions] : retained;
    });
  }, [turns]);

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

  const needsProject = planningMode && executionReview && !state?.workspace;
  useEffect(() => {
    if (needsProject) projectDialog.current?.showModal();
  }, [needsProject]);

  useEffect(() => {
    void fetch("/api/bootstrap", { headers: clientHeader })
      .then(async (response) => {
        if (!response.ok) throw new Error("无法连接本地宿主");
        return response.json() as Promise<{ token: string; state: WorkspaceState }>;
      })
      .then((data) => {
        tokenRef.current = data.token;
        setToken(data.token);
        applySnapshot(data.state, 0);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "连接失败"));
  }, [applySnapshot]);
  const proposalIdentity = state?.execution.proposal?.identity;
  const executionStatus = state?.execution.status;
  useEffect(() => {
    if (proposalIdentity) {
      setApprovals({ files: false, commands: false, disclosure: false, limits: false });
    }
  }, [proposalIdentity]);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const headers = { ...clientHeader, "X-CSRF-Token": token };
    const receive = async () => {
      try {
        const response = await fetch("/api/events", { headers, signal: controller.signal });
        if (!response.ok || !response.body) throw new Error("事件流不可用");
        setStream("实时连接");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          pending += decoder.decode(chunk.value, { stream: true });
          let boundary = pending.indexOf("\n\n");
          while (boundary >= 0) {
            const frame = pending.slice(0, boundary);
            pending = pending.slice(boundary + 2);
            if (frame.startsWith("data: ")) {
              const event = JSON.parse(frame.slice(6)) as WorkflowEvent;
              setEvents((previous) => [...previous.slice(-199), event]);
              void refreshSnapshot(controller.signal).catch(() => {
                if (!controller.signal.aborted) setStream("状态更新不可用");
              });
            }
            boundary = pending.indexOf("\n\n");
          }
        }
        if (!controller.signal.aborted) setStream("已断开，不回放缺失事件");
      } catch {
        if (!controller.signal.aborted) setStream("已断开，不回放缺失事件");
      }
    };
    void receive();
    return () => controller.abort();
  }, [token, refreshSnapshot]);

  const action = useCallback(
    async (
      name: string,
      payload: unknown,
      long = false,
      cancelRequested?: { current: boolean },
    ): Promise<WorkspaceState | null> => {
      setError("");
      const dialog = modelDialog.current?.open
        ? modelDialog.current
        : projectDialog.current?.open
          ? projectDialog.current
          : null;
      if (dialog) setSettingsError("");
      if (!long) setBusy(true);
      try {
        const request = ++nextRequest.current;
        const response = await fetch(`/api/action/${name}`, {
          method: "POST",
          headers: {
            ...clientHeader,
            "X-CSRF-Token": tokenRef.current,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error(`本地服务拒绝请求 (${response.status})`);
        const body = (await response.json()) as { result: ActionResult };
        applySnapshot(body.result.state, request);
        if (!body.result.ok) {
          if (
            name === "planning.stop" &&
            body.result.error?.message === "No planning operation is running"
          )
            return null;
          const lastChat = body.result.state.chatTurns.at(-1);
          if (
            name === "chat.send" &&
            lastChat?.status === "failed" &&
            typeof payload === "object" &&
            payload !== null &&
            "turnId" in payload &&
            payload.turnId === lastChat.id
          )
            return null;
          throw new Error(body.result.error?.message ?? "操作未完成");
        }
        return body.result.state;
      } catch (reason) {
        if (!cancelRequested?.current) {
          const message = reason instanceof Error ? reason.message : "操作失败";
          let detail = message;
          if (message.startsWith("Action rejected:")) {
            if (name === "model.configure")
              detail =
                "模型配置未保存。请检查 API Base URL 和模型名称；不要在地址或名称中包含密钥。";
            else if (name === "workspace.discover")
              detail =
                "未能打开项目。请确认路径指向已有提交的本机 Git 工作区，并用相对路径填写排除项。";
          }
          if (dialog?.open) setSettingsError(detail);
          else setError(detail);
        }
        return null;
      } finally {
        if (!long) setBusy(false);
      }
    },
    [applySnapshot],
  );
  const executionInputs = JSON.stringify({
    readPaths,
    writePaths,
    writablePaths,
    executable,
    args,
    cwd,
    seconds,
    commandSeconds,
    maxCalls,
    maxActions,
    maxCommands,
    maxOutput,
    disclosures,
  });
  const proposalChanged =
    proposalInputs?.identity !== proposalIdentity || proposalInputs?.inputs !== executionInputs;
  useEffect(() => {
    if (
      !proposalInputs ||
      proposalInputs.identity !== proposalIdentity ||
      proposalInputs.inputs === executionInputs ||
      !executionStatus ||
      !["proposed", "authorized", "running"].includes(executionStatus)
    )
      return;
    setProposalInputs(null);
    setApprovals({ files: false, commands: false, disclosure: false, limits: false });
    void action("execution.cancel", { identity: proposalInputs.identity });
  }, [action, executionInputs, proposalInputs, proposalIdentity, executionStatus]);

  async function discover() {
    const result = await action("workspace.discover", {
      root,
      exclusions: lines(excluded).map((path) => ({ path, reason: "用户排除" })),
    });
    if (result) {
      setReadPaths("");
      setWritePaths("");
      setWritablePaths("");
      projectDialog.current?.close();
    }
  }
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
    planningStopRequested.current = false;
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
        restoreDraft(submission);
        setConversation((messages) => [
          ...messages,
          { role: "assistant", content: "无法撤销旧的披露请求，请查看错误并重试。" },
        ]);
        return;
      }
      setTrackingPlan(true);
      const preview = await action("planning.preview", {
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
        restoreDraft(submission);
        setConversation((messages) => [
          ...messages,
          {
            role: "assistant",
            content: "无法预览计划调整请求，请查看错误并重试；当前计划仍保留。",
          },
        ]);
      }
      return;
    }
    if (url || newPlan) beforeConversationScope.current = new WeakSet(conversation);
    if (url) {
      setConversation((messages) => [
        ...messages,
        {
          role: "assistant",
          content: "正在读取这个公开 PR，作为讨论修改方案的依据。",
        },
      ]);
    }
    const id = crypto.randomUUID();
    const evaluation = state.evaluation.report as { id?: string; sourceIdentity?: string } | null;
    const hasEvaluation =
      !newPlan &&
      (/(?:按|根据|基于|结合|参考).{0,12}(?:评价|评审|修改建议)/.test(text) ||
        /(?:based on|use) (?:the |this )?(?:review|findings)/i.test(text)) &&
      !!evaluation?.id &&
      !!evaluation.sourceIdentity &&
      ["completed", "partial"].includes(state.evaluation.status);
    const history = conversation
      .filter((message) => message.role === "user" && !beforeConversationScope.current.has(message))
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
    const created = url
      ? await action("planning.fromPullRequest", { id, text, url }, false, planningStopRequested)
      : hasEvaluation
        ? await action("planning.fromEvaluation", {
            id,
            text,
            evaluationId: evaluation?.id,
            sourceIdentity: evaluation?.sourceIdentity,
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
                        kind: "reference",
                        locator: "visible-conversation",
                        version: "1",
                        content: conversationContext,
                        status: "available",
                      },
                    ]
                  : []),
              ],
            },
          });
    if (created) {
      setNewPlan(false);
      setTrackingPlan(true);
      const preview = await action("planning.preview", { instructions: "" });
      if (preview?.disclosure) {
        setSubmittedPlan({
          submission,
          previewId: preview.disclosure.identity,
          sequence: preview.sequence,
        });
      } else {
        restoreDraft(submission);
        setConversation((messages) => [
          ...messages,
          { role: "assistant", content: "无法预览规划请求，请查看错误并重试。" },
        ]);
      }
    } else {
      restoreDraft(submission);
      if (planningStopRequested.current) return;
      setConversation((messages) => [
        ...messages,
        {
          role: "assistant",
          content: url
            ? "读取公开 PR 或创建计划失败，请查看错误并重试。"
            : "无法创建修改计划，请查看错误并重试。",
        },
      ]);
    }
  }

  async function consentAndGeneratePlan() {
    const pending = state?.disclosure;
    if (!pending) return;
    const request = JSON.stringify(pending.request);
    const submission =
      submittedPlan?.previewId === pending.identity ? submittedPlan.submission : null;
    setSubmittedPlan(null);
    planningStopRequested.current = false;
    setPlanningBusy(true);
    try {
      const authorized = await action("planning.authorize", { identity: pending.identity });
      if (!authorized) {
        if (submission) restoreDraft(submission);
        return;
      }
      if (
        !authorized.disclosure?.authorized ||
        authorized.disclosure.identity !== pending.identity ||
        JSON.stringify(authorized.disclosure.request) !== request
      ) {
        setError("披露已变化，请重新预览并授权。");
        if (submission) restoreDraft(submission);
        return;
      }
      const generated = await action(
        "planning.generate",
        { identity: pending.identity },
        true,
        planningStopRequested,
      );
      if (!generated && submission) restoreDraft(submission);
    } finally {
      setPlanningBusy(false);
    }
  }

  const missingDisclosures = [
    ...(!disclosures.plan ? ["计划"] : []),
    ...(!disclosures["command-output"] ? ["命令输出"] : []),
    ...(!disclosures.review ? ["评审资料"] : []),
    ...(state?.model?.mode === "offline" && !disclosures["file-content"] ? ["文件内容"] : []),
  ];
  async function propose() {
    if (!state?.plan || !state.workspace || !state.model) {
      setError("先选择工作区、模型并确认计划");
      return;
    }
    try {
      const parsed = lines(args);
      if (!executable.trim()) throw new Error("请填写实际要运行的检查程序绝对路径。");
      const totalTimeMs = Number(seconds) * 1000;
      const commandTimeMs = Number(commandSeconds) * 1000;
      const command = { executable, args: parsed, cwd };
      const permission = {
        planIdentity: state.plan.identity,
        planRevision: state.plan.revision,
        workspaceIdentity: state.workspace.identity,
        readPaths: lines(readPaths),
        commandReadPaths: ["."],
        writePaths: lines(writePaths),
        writablePaths: lines(writablePaths),
        commands: [command],
        disclosures: Object.entries(disclosures)
          .filter(([, allowed]) => allowed)
          .map(([name]) => name),
        modelRecipient: state.model.recipient,
        limits: {
          totalTimeMs,
          commandTimeMs,
          modelCalls: Number(maxCalls),
          actions: Number(maxActions),
          commands: Number(maxCommands),
          outputBytes: Number(maxOutput),
        },
        expiresAt: Date.now() + totalTimeMs,
        isolation: "bubblewrap-no-network",
      };
      const checks = state.plan.plan.checks.map((check) => ({
        id: check.id,
        version: null,
        environmentIdentity: null,
        ...command,
        readPaths: ["."],
        timeoutMs: commandTimeMs,
        maxOutputBytes: Math.min(8192, Number(maxOutput)),
      }));
      const proposed = await action("execution.propose", { permission, verification: { checks } });
      if (proposed?.execution.proposal)
        setProposalInputs({
          identity: proposed.execution.proposal.identity,
          inputs: executionInputs,
        });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法创建提案");
    }
  }
  async function runExecution(identity: string) {
    setRunRequest(identity);
    try {
      await action("execution.run", { identity }, true);
    } finally {
      setRunRequest((current) => (current === identity ? null : current));
    }
  }
  const proposal = state?.execution.proposal;
  const ready = Object.values(approvals).every(Boolean);
  const chatRunning = !!chatGenerating || state?.chat?.status === "running";
  const chatDisclosure = state?.chatDisclosure;
  const previewMatches =
    !!chatDisclosure &&
    JSON.stringify(chatDisclosure.request.messages) === JSON.stringify(connectionTestMessages);
  const runningAnalysis =
    state?.suggestions.status === "running"
      ? "suggestions"
      : state?.evaluation.status === "running"
        ? "evaluation"
        : analysisBusy;
  const reviewRunning =
    state?.evaluation.status === "running" || state?.suggestions.status === "running";
  // The run action can wait on consent before it returns. Start watching on submission,
  // not just on the first "running" event (which may never reach this tab).
  const watchExecution =
    executionStatus === "running" ||
    (executionStatus === "authorized" && runRequest === proposalIdentity);
  useEffect(() => {
    if (!token || !(reviewRunning || chatRunning || watchExecution)) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (reviewRunning || chatRunning) setProgressNow(Date.now());
      if (pending) return;
      pending = true;
      try {
        await refreshSnapshot(controller.signal);
      } catch {
        // A missed progress sample does not change the task state.
      } finally {
        pending = false;
      }
    };
    if (reviewRunning || chatRunning) void refresh();
    const interval = window.setInterval(() => void refresh(), 1000);
    return () => {
      window.clearInterval(interval);
      controller.abort();
    };
  }, [token, reviewRunning, chatRunning, watchExecution, refreshSnapshot]);
  useEffect(() => {
    if (!submittedReview) return;
    const turn = state?.reviewTurns.find((item) => item.id === submittedReview.id);
    if (!turn || turn.progress.endedAt === undefined) return;
    if (
      [turn.evaluation, turn.suggestions].some(
        (result) => result?.status === "cancelled" || result?.status === "failed",
      )
    )
      restoreDraft(submittedReview);
    setSubmittedReview(null);
  }, [submittedReview, state?.reviewTurns, restoreDraft]);

  useEffect(() => {
    if (!(trackingPlan || planningMode) || !state?.plan) return;
    const plan = state.plan;
    const key = `${plan.identity}:${plan.revision}`;
    if (seenPlan.current === key) return;
    seenPlan.current = key;
    setConversation((messages) => [
      ...messages,
      {
        role: "assistant",
        label: "修改计划",
        content: `第 ${plan.revision} 版 · ${plan.plan.goal}\n${plan.plan.steps.length} 个步骤，${plan.plan.checks.length} 项检查${plan.plan.conflicts.length ? `，${plan.plan.conflicts.length} 个冲突待处理` : ""}${plan.plan.missing.length ? `，${plan.plan.missing.length} 项待补充` : ""}。`,
      },
    ]);
  }, [state?.plan, trackingPlan, planningMode]);

  async function sendConversation(shortcut?: "suggestions") {
    const text = shortcut ? "生成修改建议" : conversationInput.trim();
    if (!canStart || !text || !state) return;
    const submit = (turnId?: string) => {
      // The host supplies accepted chat/review prompts, replies and their retention boundary.
      if (!turnId) setConversation((messages) => [...messages, { role: "user", content: text }]);
      const cleared = { text: "" };
      setDraft(cleared);
      return { original: draft, cleared };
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
    const { snippet, pullRequests, includeSuggestions } = input;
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
    let review: { kind: AnalysisKind; payload: object } | undefined;
    if (url || snippet !== null) {
      const request = url ? input.request.replace(pullRequestPattern, "").trim() : input.request;
      review = {
        kind: "evaluation",
        payload: {
          target: url ?? { kind: "snippet", text: snippet },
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
    const submission = submit(turnId);
    if (!review) {
      chatCancelRequested.current = false;
      setChatGenerating("ordinary");
      try {
        const result = await action(
          "chat.send",
          {
            turnId,
            selectionId,
            messages: [{ role: "user", content: text }],
            includeRetainedContext: true,
          },
          true,
          chatCancelRequested,
        );
        if (result?.chat?.status !== "completed") restoreDraft(submission);
      } finally {
        setChatGenerating(null);
      }
      return;
    }

    const { kind, payload } = review;
    setAnalysisBusy(kind);
    try {
      const started = await action(
        `${kind}.start`,
        { turnId, selectionId, ...payload, userText: text },
        true,
      );
      if (started) {
        if (kind === "evaluation") beforeConversationScope.current = new WeakSet(conversation);
        setSubmittedReview({ ...submission, id: turnId });
      } else {
        restoreDraft(submission);
      }
    } finally {
      setAnalysisBusy(null);
    }
  }

  async function consentAndRunConnectionTest() {
    if (!chatDisclosure || !previewMatches) return;
    const { identity } = chatDisclosure;
    const request = JSON.stringify(chatDisclosure.request);
    const selectionId = state?.model?.selectionId;
    setChatBusy(true);
    try {
      const authorized = await action("chat.authorize", { identity });
      if (!authorized) return;
      if (
        !authorized.chatDisclosure?.authorized ||
        authorized.chatDisclosure.identity !== identity ||
        JSON.stringify(authorized.chatDisclosure.request) !== request
      ) {
        setError("连接检查的请求已变化，请重新预览并授权。");
        return;
      }
      chatCancelRequested.current = false;
      setChatGenerating("test");
      const result = await action("chat.generate", { identity }, true, chatCancelRequested);
      setTestResult({
        selectionId,
        status:
          result?.chat?.status === "completed"
            ? "completed"
            : chatCancelRequested.current
              ? "cancelled"
              : "failed",
      });
    } finally {
      setChatGenerating(null);
      setChatBusy(false);
    }
  }

  function cancelChat() {
    chatCancelRequested.current = !!chatGenerating;
    void action("chat.cancel", {});
  }
  const stopAction =
    executionStatus === "running" && proposalIdentity
      ? "execution.cancel"
      : reviewRunning
        ? "review.cancel"
        : state?.planningRunning
          ? "planning.stop"
          : state?.chat?.status === "running"
            ? "chat.cancel"
            : null;
  const stopTask = useCallback(async () => {
    if (!stopAction || stopInFlight.current) return;
    stopInFlight.current = true;
    setStopping(true);
    if (stopAction === "chat.cancel") chatCancelRequested.current = true;
    if (stopAction === "planning.stop") planningStopRequested.current = true;
    try {
      const payload = stopAction === "execution.cancel" ? { identity: proposalIdentity } : {};
      const result = await action(stopAction, payload, true);
      if (result && stopAction === "planning.stop" && !result.planningRunning)
        setConversation((messages) => [
          ...messages,
          { role: "assistant", content: "已停止规划。" },
        ]);
    } finally {
      stopInFlight.current = false;
      setStopping(false);
    }
  }, [action, stopAction, proposalIdentity]);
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
  const canStart =
    !!token &&
    !busy &&
    !chatBusy &&
    !chatRunning &&
    !runningAnalysis &&
    !planningBusy &&
    !watchExecution &&
    !stopAction &&
    !stopping;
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
          <span className="state" data-active={!!stopAction}>
            <span className="state-dot" />
            {state ? (stopAction ? "任务运行中" : "就绪") : "正在连接"}
          </span>
          <aside aria-label="工作区设置">
            <Button size="sm" variant="flat" onClick={() => modelDialog.current?.showModal()}>
              模型设置
            </Button>
            <dialog
              ref={modelDialog}
              className="settings-dialog"
              aria-labelledby="model-title"
              onClose={() => {
                setSettingsError("");
                setApiKey("");
              }}
            >
              <div className="settings-heading">
                <h2 id="model-title">模型设置</h2>
                <span>
                  {state?.model?.mode === "configured"
                    ? `当前：${state.model.config?.model ?? "已配置"}`
                    : state?.model?.mode === "offline"
                      ? "离线演示"
                      : "未配置"}
                </span>
                <Button size="sm" variant="flat" onClick={() => modelDialog.current?.close()}>
                  关闭
                </Button>
              </div>
              <Card className="section">
                {settingsError && (
                  <p role="alert" className="notice error">
                    {settingsError}
                  </p>
                )}
                <label className="field">
                  OpenAI-compatible API Base URL
                  <Input
                    value={endpoint}
                    onChange={(event) => setEndpoint(event.target.value)}
                    placeholder="https://api.example.com/v1"
                  />
                </label>
                <p className="muted">
                  保留服务商要求的路径前缀（如 /v1）；应用会自动追加 /chat/completions。
                </p>
                <label className="field">
                  模型名称
                  <Input value={modelName} onChange={(event) => setModelName(event.target.value)} />
                </label>
                <label className="field">
                  API 密钥（可留空，仅保存在宿主内存）
                  <Input
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                  />
                </label>
                <Button
                  disabled={!token || busy || chatBusy || !endpoint.trim() || !modelName.trim()}
                  onClick={() => {
                    const credential = apiKey;
                    setApiKey("");
                    void action("model.configure", {
                      endpoint: endpoint.trim(),
                      model: modelName.trim(),
                      apiKey: credential,
                    });
                  }}
                >
                  保存并选择模型
                </Button>
                <Button
                  variant="flat"
                  disabled={
                    !token ||
                    busy ||
                    chatBusy ||
                    chatRunning ||
                    !!runningAnalysis ||
                    state?.model?.mode !== "configured"
                  }
                  onClick={() => {
                    setTestResult(null);
                    setChatBusy(true);
                    void action("chat.preview", { messages: connectionTestMessages }).finally(() =>
                      setChatBusy(false),
                    );
                  }}
                >
                  预览连接检查
                </Button>
                {chatDisclosure && (
                  <div className="chat-disclosure">
                    <h3>连接检查预览</h3>
                    {previewMatches ? (
                      <>
                        <p className="muted">接收方：{chatDisclosure.recipient}</p>
                        <DisclosureView value={chatDisclosure.request} />
                        <div className="row">
                          <Button
                            disabled={busy || chatBusy || chatRunning || !!runningAnalysis}
                            onClick={() => void consentAndRunConnectionTest()}
                          >
                            同意并检查
                          </Button>
                          <Button variant="flat" disabled={busy || chatBusy} onClick={cancelChat}>
                            取消检查
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="muted">这不是固定测试消息，请取消并重新预览。</p>
                        <Button variant="flat" disabled={busy || chatBusy} onClick={cancelChat}>
                          取消旧请求
                        </Button>
                      </>
                    )}
                  </div>
                )}
                {chatGenerating === "test" && (
                  <div className="row">
                    <span className="muted" role="status">
                      正在检查连接…
                    </span>
                    <Button variant="flat" color="danger" disabled={busy} onClick={cancelChat}>
                      取消连接检查
                    </Button>
                  </div>
                )}
                {testResult && testResult.selectionId === state?.model?.selectionId && (
                  <p
                    role="status"
                    className={testResult.status === "failed" ? "notice error" : "muted"}
                  >
                    {testResult.status === "completed"
                      ? "连接检查完成，模型服务已响应。"
                      : testResult.status === "cancelled"
                        ? "已取消连接检查。"
                        : "连接检查未完成。请检查模型设置后重试。"}
                  </p>
                )}
                <Button
                  variant="flat"
                  onClick={() => void action("model.configured", {})}
                  disabled={busy}
                >
                  使用宿主配置的模型
                </Button>
                <details>
                  <summary>离线演示（不调用真实模型）</summary>
                  <p className="muted">
                    仅用于可重复验收：将指定文件替换为以下完整文本，不理解自然语言，不代表真实模型效果。执行仍需审核计划和权限。
                  </p>
                  <label className="field">
                    目标文件相对路径
                    <Input
                      value={offlineTarget}
                      onChange={(event) => setOfflineTarget(event.target.value)}
                    />
                  </label>
                  <label className="field">
                    替换后的完整文本
                    <Textarea
                      value={offlineReplacement}
                      onChange={(event) => setOfflineReplacement(event.target.value)}
                    />
                  </label>
                  <label className="field">
                    检查说明
                    <Input
                      value={offlineCheck}
                      onChange={(event) => setOfflineCheck(event.target.value)}
                    />
                  </label>
                  <Button
                    variant="flat"
                    disabled={busy || !offlineTarget.trim()}
                    onClick={() => {
                      void action("model.offline", {
                        targetPath: offlineTarget,
                        replacement: offlineReplacement,
                        checkDescription: offlineCheck,
                      }).then((result) => {
                        if (result) {
                          setReadPaths(offlineTarget);
                          setWritePaths(offlineTarget);
                          setArgs(offlineTarget);
                        }
                      });
                    }}
                  >
                    选择离线演示
                  </Button>
                </details>
              </Card>
            </dialog>
            {planningMode && executionReview && (
              <>
                <Button size="sm" variant="flat" onClick={() => projectDialog.current?.showModal()}>
                  项目设置
                </Button>
                <dialog
                  ref={projectDialog}
                  className="settings-dialog"
                  aria-labelledby="project-title"
                  onClose={() => {
                    setSettingsError("");
                    if (!state?.workspace) setExecutionReview(false);
                  }}
                >
                  <div className="settings-heading">
                    <h2 id="project-title">项目设置</h2>
                    <Button size="sm" variant="flat" onClick={() => projectDialog.current?.close()}>
                      关闭
                    </Button>
                  </div>
                  <Card className="section">
                    <h2>项目文件夹</h2>
                    {settingsError && (
                      <p role="alert" className="notice error">
                        {settingsError}
                      </p>
                    )}
                    {state?.workspace && <p className="muted">更换项目会清除当前执行准备。</p>}
                    <p className="notice">
                      发现会列出 Git
                      已跟踪、未跟踪和忽略文件的路径。请先排除凭据、密钥及其他敏感文件；发现不会发送内容给模型。
                    </p>
                    <label className="field">
                      项目路径（支持 WSL 路径及 Windows 盘符路径）
                      <Input
                        value={root}
                        onChange={(event) => setRoot(event.target.value)}
                        placeholder="例如 E:\project 或 /home/user/project"
                      />
                    </label>
                    <details>
                      <summary>排除敏感文件（选择项目前设置）</summary>
                      <label className="field">
                        排除相对路径（每行一个）
                        <Textarea
                          value={excluded}
                          onChange={(event) => setExcluded(event.target.value)}
                          placeholder=".env"
                        />
                      </label>
                    </details>
                    <Button
                      disabled={!token || busy || !root.trim()}
                      onClick={() => void discover()}
                    >
                      选择项目
                    </Button>
                    {state?.workspace && <p className="muted">已选择：{state.workspace.root}</p>}
                  </Card>
                </dialog>
              </>
            )}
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
                  disabled={busy || planningBusy}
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
            {planningMode && (state?.disclosure || state?.plan || planningBusy) && (
              <Card className="section workflow-card">
                {planningBusy && (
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
                    <Button
                      disabled={busy || planningBusy}
                      onClick={() => void consentAndGeneratePlan()}
                    >
                      {state.plan ? "发送意见并修订计划" : "发送意见并拟定计划"}
                    </Button>
                    <Button
                      variant="flat"
                      disabled={busy || planningBusy}
                      onClick={() =>
                        void action("planning.dismissPreview", {
                          identity: state.disclosure?.identity,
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
                      <fieldset disabled={busy || planningBusy || !!state.disclosure || newPlan}>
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
                            identity: state.plan?.identity,
                            revision: state.plan?.revision,
                          });
                          if (confirmed?.plan?.eligible)
                            setConversation((messages) => [
                              ...messages,
                              {
                                role: "assistant",
                                content:
                                  "计划已确认。还没有改动代码；可以继续审核执行，也可以回复修改意见。",
                              },
                            ]);
                        }}
                        disabled={
                          busy ||
                          planningBusy ||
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
                            identity: state.plan?.identity,
                            revision: state.plan?.revision,
                          });
                          if (rejected) {
                            setExecutionReview(false);
                            setConversation((messages) => [
                              ...messages,
                              {
                                role: "assistant",
                                content: "这版不执行。直接回复你不同意的地方，我会按你的意见调整。",
                              },
                            ]);
                          }
                        }}
                        disabled={busy}
                      >
                        {state.plan.eligible ? "撤回同意" : "拒绝此计划"}
                      </Button>
                    </div>
                    {state.plan.eligible && !state.disclosure && (
                      <Button onClick={() => setExecutionReview(true)}>在此执行</Button>
                    )}
                  </>
                )}
              </Card>
            )}
            {planningMode &&
              executionReview &&
              !!state?.workspace &&
              !state?.disclosure &&
              state?.plan?.eligible && (
                <Card className="section workflow-card">
                  <h2>审核执行权限</h2>
                  <p className="muted">勾选允许读写的文件。检查命令可读取整个隔离副本。</p>
                  <div className="path-list">
                    {state.workspace?.candidates
                      .filter((candidate) => !candidate.exclusionReason)
                      .map((candidate) => (
                        <div className="permission-path" key={candidate.path}>
                          <span>{candidate.path}</span>
                          {(
                            [
                              ["读取", readPaths, setReadPaths],
                              ["写入", writePaths, setWritePaths],
                            ] as const
                          ).map(([label, value, setter]) => (
                            <label className="check" key={label}>
                              <input
                                type="checkbox"
                                checked={lines(value).includes(candidate.path)}
                                onChange={(event) => {
                                  const paths = lines(value).filter(
                                    (path) => path !== candidate.path,
                                  );
                                  if (event.target.checked) paths.push(candidate.path);
                                  setter(paths.join("\n"));
                                }}
                              />
                              {label}
                            </label>
                          ))}
                        </div>
                      ))}
                  </div>
                  <details>
                    <summary>手动指定其他相对路径及命令可写子目录</summary>
                    <label className="field">
                      可读取文件（每行一个）
                      <Textarea
                        value={readPaths}
                        onChange={(event) => setReadPaths(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      可写文件（每行一个）
                      <Textarea
                        value={writePaths}
                        onChange={(event) => setWritePaths(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      命令可写子目录（每行一个，可留空）
                      <Textarea
                        value={writablePaths}
                        onChange={(event) => setWritablePaths(event.target.value)}
                      />
                    </label>
                  </details>
                  <p className="muted">
                    请选择真实的检查程序和参数；同一命令将用于计划中的每项独立检查。运行后才会显示实际结果，不代表模型已经执行过检查。
                  </p>
                  <div className="grid2">
                    <label className="field">
                      检查程序绝对路径
                      <Input
                        value={executable}
                        onChange={(event) => setExecutable(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      工作目录
                      <Input value={cwd} onChange={(event) => setCwd(event.target.value)} />
                    </label>
                  </div>
                  <label className="field">
                    命令参数（每行一个参数；不经过 shell）
                    <Textarea value={args} onChange={(event) => setArgs(event.target.value)} />
                  </label>
                  <p className="muted">
                    资源限制：总计 {seconds} 秒、单命令 {commandSeconds} 秒；最多模型调用 {maxCalls}{" "}
                    次、动作 {maxActions} 次、命令 {maxCommands} 次，输出 {maxOutput} 字节。
                  </p>
                  <details>
                    <summary>调整资源限制</summary>
                    <div className="grid2">
                      <label className="field">
                        总时间 / 秒
                        <Input
                          type="number"
                          value={seconds}
                          onChange={(event) => setSeconds(event.target.value)}
                        />
                      </label>
                      <label className="field">
                        单命令时间 / 秒
                        <Input
                          type="number"
                          value={commandSeconds}
                          onChange={(event) => setCommandSeconds(event.target.value)}
                        />
                      </label>
                      <label className="field">
                        模型调用次数
                        <Input
                          type="number"
                          value={maxCalls}
                          onChange={(event) => setMaxCalls(event.target.value)}
                        />
                      </label>
                      <label className="field">
                        动作次数
                        <Input
                          type="number"
                          value={maxActions}
                          onChange={(event) => setMaxActions(event.target.value)}
                        />
                      </label>
                      <label className="field">
                        命令次数
                        <Input
                          type="number"
                          value={maxCommands}
                          onChange={(event) => setMaxCommands(event.target.value)}
                        />
                      </label>
                      <label className="field">
                        输出预算 / 字节
                        <Input
                          type="number"
                          value={maxOutput}
                          onChange={(event) => setMaxOutput(event.target.value)}
                        />
                      </label>
                    </div>
                  </details>
                  <p className="muted">
                    数据披露项：真实模型可能产生费用；此处不能保证硬费用、内存或文件读写字节上限。不支持联网安装。
                  </p>
                  {Object.entries({
                    plan: "计划",
                    "file-content": "文件内容",
                    "command-output": "命令输出",
                    review: "评审资料",
                  }).map(([key, label]) => (
                    <label className="check" key={key}>
                      <input
                        type="checkbox"
                        checked={disclosures[key as keyof typeof disclosures]}
                        onChange={(event) =>
                          setDisclosures({ ...disclosures, [key]: event.target.checked })
                        }
                      />
                      允许向选定模型披露{label}
                    </label>
                  ))}
                  {!!missingDisclosures.length && (
                    <p className="notice">
                      生成独立检查提案还需勾选：{missingDisclosures.join("、")}。
                    </p>
                  )}
                  {state.model?.mode === "configured" &&
                    readPaths.trim() &&
                    !disclosures["file-content"] && (
                      <p className="muted">如需模型读取所选文件，请允许披露文件内容。</p>
                    )}
                  <div className="row">
                    <Button
                      variant="flat"
                      onClick={() => void propose()}
                      disabled={
                        busy ||
                        !!missingDisclosures.length ||
                        !state?.plan?.eligible ||
                        !state.workspace ||
                        watchExecution ||
                        (!!proposalInputs &&
                          proposalInputs.identity === proposalIdentity &&
                          proposalChanged &&
                          (executionStatus === "proposed" || executionStatus === "authorized"))
                      }
                    >
                      生成待审核提案
                    </Button>
                  </div>
                  {proposal && (
                    <>
                      {proposalChanged && (
                        <p className="notice">权限或命令已变化，请重新生成提案并审核。</p>
                      )}
                      <h3>当前提案与独立检查</h3>
                      <p>
                        模型可读取：{proposal.permission.readPaths.join("、") || "无"}；可修改：
                        {proposal.permission.writePaths.join("、") || "无"}。
                      </p>
                      <p>
                        命令可读取：{proposal.permission.commandReadPaths.join("、") || "无"}
                        ；可写目录：{proposal.permission.writablePaths.join("、") || "无"}。
                      </p>
                      <p>
                        接收方：{proposal.permission.modelRecipient}；允许披露：
                        {proposal.permission.disclosures.join("、") || "无"}。
                      </p>
                      <p>独立检查命令：</p>
                      <ul>
                        {proposal.permission.commands.map((command) => (
                          <li key={JSON.stringify(command)}>
                            {JSON.stringify([command.executable, ...command.args])}（工作目录：
                            {command.cwd}）
                          </li>
                        ))}
                      </ul>
                      <p>
                        授权有效至：{new Date(proposal.permission.expiresAt).toLocaleString()}
                        ；资源上限：
                      </p>
                      <DisclosureView value={proposal.permission.limits} />
                      <details>
                        <summary>查看原始提案</summary>
                        <pre className="data">
                          {pretty({
                            identity: proposal.identity,
                            permission: proposal.permission,
                            verification: state?.execution.verification,
                          })}
                        </pre>
                      </details>
                      {Object.entries({
                        files: "已审核文件读写范围",
                        commands: "已审核具体命令与全副本读取",
                        disclosure: "已审核接收方和分别列出的资料披露",
                        limits: "已审核可实施资源上限、期限及费用风险",
                      }).map(([key, label]) => (
                        <label className="check" key={key}>
                          <input
                            type="checkbox"
                            checked={approvals[key as keyof typeof approvals]}
                            onChange={(event) =>
                              setApprovals({ ...approvals, [key]: event.target.checked })
                            }
                          />
                          {label}
                        </label>
                      ))}
                      <div className="row">
                        <Button
                          onClick={() =>
                            void action("execution.authorize", {
                              identity: proposal.identity,
                              decisionRef: `local-user-${crypto.randomUUID()}`,
                            })
                          }
                          disabled={
                            busy || !ready || proposalChanged || executionStatus !== "proposed"
                          }
                        >
                          分别授权此提案
                        </Button>
                        <Button
                          onClick={() => void runExecution(proposal.identity)}
                          disabled={
                            executionStatus !== "authorized" || proposalChanged || !!runRequest
                          }
                        >
                          开始受控执行
                        </Button>
                        {state?.execution.status === "authorized" && (
                          <Button
                            variant="flat"
                            color="danger"
                            onClick={() =>
                              void action("execution.cancel", { identity: proposal.identity })
                            }
                          >
                            撤销授权
                          </Button>
                        )}
                      </div>
                    </>
                  )}
                </Card>
              )}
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
                        disabled={busy}
                        onClick={() =>
                          void action("execution.disclosure.allow", {
                            identity: state.executionDisclosure?.identity,
                          })
                        }
                      >
                        同意本次发送
                      </Button>
                      <Button
                        variant="flat"
                        color="danger"
                        disabled={busy}
                        onClick={() =>
                          void action("execution.disclosure.deny", {
                            identity: state.executionDisclosure?.identity,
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
                    onClick={() => void action("report.reveal", { allowFullCandidateDiff: true })}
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
