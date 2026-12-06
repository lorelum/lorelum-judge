import { evaluateCode, generateCodeSuggestions } from "@lorelum/judge";
import type { CodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ModelPort, RuntimeMessage } from "@lorelum/judge-runtime";

export const labels = { chat: "模型回复", evaluation: "代码评价", suggestions: "修改建议" };
const outcomes = {
  completed: "已完成",
  partial: "部分结果",
  failed: "失败",
  cancelled: "已取消",
};
export type Kind = keyof typeof labels;
export type Outcome = keyof typeof outcomes;

export interface TaskResult {
  status: Outcome;
  text: string;
  report?: string;
  evaluation?: CodeEvaluationReport;
}

type EvaluationInput = Parameters<typeof evaluateCode>[0];
type JudgePorts = Parameters<typeof evaluateCode>[1];
type Submission = { kind: "chat" } | { kind: "evaluation"; input: EvaluationInput };
const prLink = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?![\w/-])/i;
const fencedCode = /```[^\n]*\n([\s\S]*?)```/;

export function parseSubmission(text: string, snippet: boolean): Submission {
  if (snippet) return { kind: "evaluation", input: { target: { kind: "snippet", text } } };
  const pr = text.match(prLink)?.[0];
  const fence = text.match(fencedCode);
  if (pr && fence) throw new Error("请在同一次评价中只提供一段代码或一个 PR 链接。");
  const material = pr ?? fence?.[0];
  if (!material) return { kind: "chat" };
  const request = text.replace(material, "").trim();
  return {
    kind: "evaluation",
    input: {
      target: pr ? { kind: "github", url: pr } : { kind: "snippet", text: fence?.[1] ?? "" },
      ...(request ? { request } : {}),
    },
  };
}

export function taskResult(
  kind: Kind,
  status: Outcome,
  summary?: string,
  report?: string,
): TaskResult {
  const label = `${labels[kind]}${outcomes[status]}。`;
  return {
    status,
    text: summary ? `${summary}\n\n${label}` : label,
    ...(report ? { report } : {}),
  };
}

export async function runChat(
  model: ModelPort,
  runId: string,
  signal: AbortSignal,
  messages: readonly RuntimeMessage[],
): Promise<TaskResult> {
  const reply = await model.generate({ runId, stepIndex: 0, signal, messages, tools: [] });
  if (reply.kind !== "message") throw new Error("模型未返回文本。");
  return { status: "completed", text: reply.content };
}

export async function runEvaluation(
  input: EvaluationInput,
  ports: JudgePorts,
): Promise<TaskResult> {
  const result = await evaluateCode(input, ports);
  if (!result.ok)
    return taskResult("evaluation", "failed", undefined, JSON.stringify(result.issues, null, 2));
  const evaluation = result.value;
  const findings = evaluation.result?.problems ?? [];
  const judgment = evaluation.result?.verdicts.find(
    ({ verdict }) => verdict === "unmet" || verdict === "weak",
  );
  const summary = findings.length
    ? findings
        .slice(0, 5)
        .map(({ title, condition, impact }) =>
          [title, condition, impact].filter(Boolean).join("\n"),
        )
        .join("\n\n")
    : judgment?.rationale;
  const diagnostics = [
    ...evaluation.preparation.flatMap(({ stage, error }) => (error ? [`${stage}: ${error}`] : [])),
    ...evaluation.issues.map(({ code, message }) => `${code}: ${message}`),
  ];
  const report = diagnostics.length
    ? `${result.text}\n\n## 诊断\n\n${diagnostics.map((line) => `- ${line}`).join("\n")}`
    : result.text;
  return { ...taskResult("evaluation", evaluation.status, summary, report), evaluation };
}

export async function runSuggestions(
  evaluation: CodeEvaluationReport,
  ports: JudgePorts,
): Promise<TaskResult> {
  const result = await generateCodeSuggestions({ evaluation }, ports);
  if (!result.ok)
    return taskResult("suggestions", "failed", undefined, JSON.stringify(result.issues, null, 2));
  const suggestions = result.value.result?.suggestions ?? [];
  const summary = suggestions.length
    ? suggestions
        .slice(0, 5)
        .map(({ problem, direction }) => `${problem}\n${direction}`)
        .join("\n\n")
    : result.value.gaps[0]?.message;
  return taskResult("suggestions", result.value.status, summary, result.text);
}
