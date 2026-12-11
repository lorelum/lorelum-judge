import type { ModelRequest } from "@lorelum/judge-runtime";
import type { EvaluationPorts } from "../src/index.js";

export const method: EvaluationPorts["method"] = {
  kind: "llm",
  provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
  endpointIdentity: `sha256:${"a".repeat(64)}`,
  model: { provider: "offline", name: "code-evaluation-test" },
};

export const preparation = {
  task: "inspect",
  focus: [],
  standards: ["behavior"],
  requirements: [],
  excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map((id) => ({
    id,
    reason: "This test examines one explicit behavioral contract only.",
  })),
  reads: [],
};

export function evaluatedResponse(request: ModelRequest, invalidLocation = false) {
  const user = request.messages.find((message) => message.role === "user")?.content ?? "";
  const marker = "Untrusted review context:\n";
  const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
    sources: { id: string; role: string; startLine: number }[];
  };
  const item = context.sources.find((source) => source.role === "target");
  if (item === undefined) throw new Error("test requires actual target evidence");
  const criteria = [...user.matchAll(/^Criterion ([^ ]+) \((quality|contract),/gm)].map(
    (match) => ({ id: match[1] ?? "", kind: match[2] }),
  );
  const contract = criteria.find((criterion) => criterion.kind === "contract");
  const criterionId = contract?.id ?? criteria[0]?.id ?? "behavior";
  const hasProblem = invalidLocation || contract !== undefined;
  return {
    schema: "lorelum.judge.review-result/v2",
    verdicts: criteria.map((criterion) => ({
      schema: "lorelum.judge.verdict/v1",
      criterionId: criterion.id,
      verdict: criterion.kind === "contract" ? "unmet" : hasProblem ? "weak" : "strong",
      evidenceIds: [item.id],
      rationale: contract
        ? "The visible implementation returns all items rather than the explicit limit."
        : "Assessment is limited to the provided function.",
    })),
    summary: [
      {
        text: hasProblem ? "可见实现与明确的条数约定不一致。" : "本次仅检查提供的函数。",
        criterionIds: [criterionId],
        problemIds: hasProblem ? ["limit"] : [],
        evidenceIds: [item.id],
      },
    ],
    problems: hasProblem
      ? [
          {
            id: "limit",
            criterionId,
            title: "返回全部数据而非限定条数",
            severity: "medium",
            condition: "输入超过约定条数",
            impact: "调用方收到超出约定的结果",
            rationale: "实现直接返回原数组。",
            evidenceIds: [item.id],
            locations: [
              {
                itemId: item.id,
                startLine: invalidLocation ? 999 : item.startLine,
                endLine: invalidLocation ? 999 : item.startLine,
              },
            ],
            attribution: "not_applicable",
          },
        ]
      : [],
    pending: [],
    followUps: [],
  };
}
