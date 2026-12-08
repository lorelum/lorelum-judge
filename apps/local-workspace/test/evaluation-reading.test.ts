import { expect, test } from "bun:test";
import type { CodeEvaluationReport, CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";
import { readEvaluation } from "../src/evaluation-reading.js";

type Result = NonNullable<CodeEvaluationReport["result"]>;

function source(id: string, path: string): CodeSourceItem {
  return {
    id,
    path,
    role: "target",
    side: "new",
    version: "head",
    contentIdentity: id,
    text: "",
    startLine: 1,
    endLine: 80,
    complete: true,
    provenance: "github",
  };
}

function stored(result: Partial<Result> = {}): CodeEvaluationReport {
  return {
    schema: "lorelum.judge.code-evaluation-report/v1",
    rendererVersion: "lorelum.judge.code-report-renderer/v7",
    id: "review",
    request: "评价这个 PR",
    status: "partial",
    sourceIdentity: "snapshot",
    source: {
      schema: "lorelum.judge.source-snapshot/v1",
      items: [
        source("design", "openspec/changes/advance-task-aware-semantic-retrieval/design.md"),
        source("harness", "docs/development/semantic-retrieval-benchmark-harness.md"),
        source("protocol", "packages/backend/src/benchmark/semantic-retrieval-protocol.ts"),
      ],
      consistent: true,
      discovered: [],
      omitted: [],
      issues: [],
      comparisons: [{ source: "PR", kind: "github", base: "base", head: "head" }],
    },
    preparation: [],
    issues: [],
    limitations: [],
    result: {
      schema: "lorelum.judge.review-result/v2",
      pending: [],
      problems: [],
      summary: [],
      verdicts: [],
      followUps: [],
      ...result,
    },
  };
}

const mismatch: CodeProblem = {
  id: "status",
  criterionId: "maintenance",
  title: "设计文档与协议文档使用不同的成功/失败状态名",
  condition:
    "benchmark runner 作者按设计文档里的 status: success 或 status: failure 实现响应解析时。",
  impact: "实际 stdout 是 status: ok 或 status: error，runner 可能把一次有效检索判成协议失败。",
  rationale: "设计文档写 success/failure，harness 文档和协议类型却使用 ok/error。",
  severity: "low",
  attribution: "introduced",
  locations: [
    { itemId: "design", startLine: 55, endLine: 63 },
    { itemId: "harness", startLine: 53, endLine: 69 },
    { itemId: "protocol", startLine: 45, endLine: 54 },
  ],
  evidenceIds: ["design", "harness", "protocol"],
};

const pendingRanking = {
  id: "ranking",
  criterionId: "behavior",
  question: "核心语义排序是先全量排序再截 K 吗？",
  reason: "缺少 query-service、projection、reader 的可见实现，无法确认实际顺序。",
  evidenceIds: ["design"],
};

function verdict(
  criterionId: string,
  value: Result["verdicts"][number]["verdict"],
  rationale: string,
): Result["verdicts"][number] {
  return {
    schema: "lorelum.judge.verdict/v1",
    criterionId,
    verdict: value,
    rationale,
    evidenceIds: ["design"],
  };
}

test("#272: the answer is a protocol conflict, not a count or a judgment on uninspected ranking code", () => {
  const record = stored({
    problems: [mismatch],
    summary: [
      {
        text: mismatch.rationale,
        problemIds: ["status"],
        criterionIds: [],
        evidenceIds: ["design"],
      },
    ],
    verdicts: [
      verdict("maintenance", "weak", "协议状态名不一致会让 runner 出错。"),
      verdict("behavior", "unknown", "没有看到核心排序逻辑。"),
      verdict("boundaries", "adequate", "非法 cache root 的路由细节未看到，属于有限不足。"),
    ],
    pending: [
      pendingRanking,
      {
        id: "cache-root",
        criterionId: "boundaries",
        question: "缓存根目录不是绝对路径时，路由会返回什么错误？",
        reason: "协议只把 EmbeddingError 映射成 runtime_unavailable。",
        evidenceIds: ["protocol"],
      },
      {
        id: "version",
        criterionId: "behavior",
        question: "最终的 SEMANTIC_INDEX_VERSION 是 2 还是 3？",
        reason: "缺少新版本的 metadata.ts。",
        evidenceIds: ["design"],
      },
    ],
  });
  record.issues.push({ code: "byte_or_file_limit", message: "已取得材料达到数量上限。" });
  const { summary, details } = readEvaluation(record);
  expect(summary.startsWith(`本次改动引入：${mismatch.title}`)).toBe(true);
  expect(summary).toContain(
    `status: success 或 status: failure 实现响应解析时，${mismatch.impact}`,
  );
  expect(summary).toContain(pendingRanking.question);
  expect(summary).toContain(pendingRanking.reason);
  expect(summary).toContain("只适用于已审阅的材料；没有运行代码或测试");
  expect(summary).not.toContain(".md:");
  expect(details).toContain("design.md:55–63（修改后）");
  expect(details).toContain("runtime_unavailable");
  expect(details).toContain("缺少新版本的 metadata.ts");
  expect(details).not.toContain(mismatch.impact);
  expect(details).not.toContain(pendingRanking.reason);
  expect(summary + details).not.toMatch(
    /有限不足|协议状态名不一致会让 runner 出错|byte_or_file_limit|正式投影/,
  );
  expect(summary).not.toContain("没有看到核心排序逻辑。");
  expect(summary + details).not.toContain(mismatch.rationale);
});

test("expansion retains separate evidence gaps under one criterion and independent conclusions", () => {
  const separateGap = "还缺少不同索引规模下的查询延迟。";
  const independent = "已读到的协议只返回状态和 Practice ID，不回显正文。";
  const record = stored({
    problems: [mismatch],
    pending: [pendingRanking, { ...pendingRanking, id: "repeated" }],
    verdicts: [
      verdict("behavior", "unknown", separateGap),
      verdict("another", "insufficient", pendingRanking.reason),
    ],
    summary: [
      { text: independent, problemIds: [], criterionIds: ["security"], evidenceIds: ["protocol"] },
      { text: pendingRanking.reason, problemIds: [], criterionIds: ["behavior"], evidenceIds: [] },
    ],
  });
  record.source.omitted.push("reader.ts", "unread-other.ts");
  const { summary, details } = readEvaluation(record);
  expect(summary).toContain(pendingRanking.question);
  expect(summary).toContain(pendingRanking.reason);
  expect(summary).not.toContain(separateGap);
  expect(details).toContain(separateGap);
  expect(details).not.toContain(pendingRanking.question);
  expect(details).not.toContain(pendingRanking.reason);
  expect(details).toContain(independent);
  expect(details).toContain("有材料未能取得，例如 reader.ts");
  expect(details).not.toContain("unread-other.ts");
});

test("comparison attribution takes precedence over severity and preserves independent problems at one location", () => {
  const prior = {
    ...mismatch,
    title: "旧问题",
    severity: "high",
    attribution: "pre_existing",
  } as const;
  const uncertain = { ...mismatch, title: "来源不明的问题", attribution: "undetermined" } as const;
  const amplified = { ...mismatch, title: "影响扩大", attribution: "amplified" } as const;
  const reading = readEvaluation(stored({ problems: [prior, uncertain, amplified] }));
  expect(reading.summary).toContain("本次改动加重或暴露了原有问题：影响扩大");
  expect(reading.summary).not.toContain("旧问题");
  expect(reading.details).toContain("改动前已存在：旧问题");
  expect(reading.details).toContain("不能确定是否由本次改动引起：来源不明的问题");
  const onlyPrior = readEvaluation(stored({ problems: [prior] }));
  expect(onlyPrior.summary).toContain("未确认有本次新增或加重的问题");
  expect(onlyPrior.details).toContain("改动前已存在：旧问题");
});

test("a verdict without a separate finding retains its basis, including uncertainty", () => {
  const evidence = "已读到的分支返回空列表，但没有调用方约定可供核对。";
  const record = stored({ verdicts: [verdict("behavior", "weak", evidence)] });
  record.source.comparisons = [];
  const reading = readEvaluation(record);
  expect(reading.summary).toContain(evidence);
  expect(reading.summary).not.toMatch(/引入|加重|已确认问题/);
  expect(reading.details).toBe("");
  const unknown = readEvaluation(
    stored({ verdicts: [verdict("behavior", "unknown", "没有读到查询实现。")] }),
  );
  expect(unknown.summary).toContain("还不能确认：没有读到查询实现。");
  expect(unknown.summary).not.toMatch(/存在不足|存在缺陷/);
});

test("cancelled and failed runs distinguish no result from retained observations", () => {
  const report = stored({ problems: [mismatch] });
  report.status = "cancelled";
  expect(readEvaluation(report).summary).toContain("评价已取消。以下仅是停止前取得的观察。");
  expect(readEvaluation(report).summary).toContain(mismatch.impact);
  delete report.result;
  expect(readEvaluation(report).summary).toContain("评价已取消。没有形成评价结果");
  report.status = "failed";
  expect(readEvaluation(report).summary).toContain("评价未完成。没有形成评价结果");
  report.issues.push({ code: "timeout", message: "超时" });
  expect(readEvaluation(report).summary).toContain("评价超时。没有形成评价结果");
});

test("without an open question the reader can still see a concrete missing source and freshness limit", () => {
  const report = stored();
  report.source.omitted.push("ranking.ts");
  report.source.consistent = false;
  const { summary } = readEvaluation(report);
  expect(summary).toContain("有材料未能取得，例如 ranking.ts");
  expect(summary).toContain("只对应当时检查的版本");
});
