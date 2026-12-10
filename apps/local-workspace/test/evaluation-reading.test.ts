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
      comparisons: [
        {
          source: "PR",
          kind: "github",
          base: "base",
          head: "head",
          addedPaths: [],
          deletedPaths: [],
        },
      ],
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

test("historical result leads with the review decision and relevant missing revisions", () => {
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
      verdict(
        "behavior",
        "unknown",
        "可见证据主要是规格和协议；query-service、projection、reader 的实现没有显示，无法确认排序顺序。",
      ),
      verdict(
        "boundaries",
        "adequate",
        "协议校验五个字段、N/K 和 Profile；非法 cache root 的路由细节仍未看到，属于有限不足。",
      ),
      verdict(
        "security",
        "adequate",
        "响应只返回状态和 ID，不回显正文；缓存测试检查输出中不含路径。",
      ),
      verdict(
        "concurrency",
        "unknown",
        "测试列出了租约期间 prune 的场景，但未读到 lease 的实现，不能确认并发清理行为。",
      ),
    ],
    pending: [
      pendingRanking,
      {
        id: "cache-root",
        criterionId: "boundaries",
        question: "CACHE_ROOT 为相对路径时，路由层会抛出哪类错误？",
        reason:
          "协议只把 EmbeddingError 映射成 runtime_unavailable；如果路由抛出普通错误，文档约定就不会成立。",
        evidenceIds: ["protocol"],
      },
      {
        id: "version",
        criterionId: "behavior",
        question: "最终的 SEMANTIC_INDEX_VERSION 是 2 还是 3？",
        reason: "设计写的是 3，可见的旧代码是 2；缺少新 metadata.ts，无法判断旧索引是否会失效。",
        evidenceIds: ["design"],
      },
    ],
  });
  record.source.omitted = [
    "src/reader.test.ts",
    "src/metadata.ts",
    "src/query-service.ts",
    "src/projection.ts",
    "src/reader.ts",
  ];
  record.source.items.push({
    ...source("metadata-old", "src/metadata.ts"),
    side: "old",
    version: "base",
  });
  record.issues.push({ code: "byte_or_file_limit", message: "已取得材料达到数量上限。" });
  const { summary, details } = readEvaluation(record);
  expect(summary.split("\n")[0]).toContain("证据不足以建议批准");
  const scope = summary.split("\n\n")[1] ?? "";
  for (const name of ["query-service.ts", "reader.ts", "projection.ts", "metadata.ts（修改后）"])
    expect(scope).toContain(name);
  expect(scope).toContain("规格和协议");
  expect(scope).not.toContain("reader.test.ts");
  expect(scope).toContain("未运行代码或测试");
  expect(summary).toContain(
    `status: success 或 status: failure 实现响应解析时，${mismatch.impact}`,
  );
  expect(summary).toContain("design.md:55–63");
  expect(details).toContain("审查方需补读并核实");
  expect(details.indexOf("SEMANTIC_INDEX_VERSION")).toBeLessThan(details.indexOf("CACHE_ROOT"));
  expect(details).toContain("无法判断旧索引是否会失效");
  expect(details).toContain("如果路由抛出普通错误");
  expect(details).toContain("runtime_unavailable");
  expect(details).toContain("尚未覆盖，需补审");
  expect(details).toContain(pendingRanking.question);
  expect(details).toContain("未读到 lease 的实现");
  expect(details).toContain("协议校验五个字段、N/K 和 Profile");
  expect(details).toContain("缓存测试检查输出中不含路径");
  expect(details).not.toContain(pendingRanking.reason);
  for (const text of [mismatch.title, mismatch.impact, mismatch.rationale, "design.md:55–63"])
    expect((summary + details).split(text)).toHaveLength(2);
  expect(summary + details).not.toMatch(
    /有限不足|协议状态名不一致会让 runner 出错|byte_or_file_limit|正式投影/,
  );
  expect(summary + details).not.toContain("应由作者补");
});

test("expansion retains separate evidence gaps under one criterion and independent conclusions", () => {
  const separateGap = "还缺少不同索引规模下的查询延迟。";
  const independent = "已读到的协议只返回状态和 Practice ID，不回显正文。";
  const record = stored({
    problems: [mismatch],
    pending: [pendingRanking, { ...pendingRanking, id: "repeated" }],
    verdicts: [
      verdict("performance", "unknown", separateGap),
      verdict("another", "insufficient", pendingRanking.reason),
      verdict("behavior", "unknown", "reader 的实现没有显示，无法确认超时后是否取消游标。"),
    ],
    summary: [
      {
        text: independent,
        problemIds: [],
        criterionIds: [mismatch.criterionId],
        evidenceIds: ["protocol"],
      },
      { text: pendingRanking.reason, problemIds: [], criterionIds: ["behavior"], evidenceIds: [] },
    ],
  });
  record.source.omitted.push("reader.ts", "unread-other.ts");
  const { summary, details } = readEvaluation(record);
  expect(summary).toContain("未取得的材料包括 reader.ts");
  expect(summary).not.toContain(separateGap);
  expect(details).toContain(separateGap);
  expect(details.split(pendingRanking.question)).toHaveLength(2);
  expect(details).toContain(pendingRanking.reason);
  expect(details).toContain("无法确认超时后是否取消游标");
  expect(details).toContain(independent);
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

test("same headline and location retain each finding's recorded reason and supporting source", () => {
  const issue = {
    ...mismatch,
    locations: [{ itemId: "design", startLine: 55, endLine: 63 }],
  };
  const first = {
    ...issue,
    rationale: "成功分支解析了旧字段。",
    evidenceIds: ["design", "harness"],
  };
  const second = {
    ...issue,
    id: "different-branch",
    rationale: "失败分支比较了旧枚举。",
    evidenceIds: ["design", "protocol"],
  };
  const { summary } = readEvaluation(stored({ problems: [first, second] }));
  const findings = summary.split(`• 本次改动引入：${mismatch.title}`);
  expect(findings).toHaveLength(3);
  expect(findings[1]).toContain(first.rationale);
  expect(findings[1]).toContain("semantic-retrieval-benchmark-harness.md");
  expect(findings[2]).toContain(second.rationale);
  expect(findings[2]).toContain("semantic-retrieval-protocol.ts");
});

test("a unique finding keeps the causal link and the old source cited without a location", () => {
  const path = "src/reader.ts";
  const rationale = "旧实现会补上默认值；新分支先解构参数，因此空输入不会进入回退分支。";
  const problem: CodeProblem = {
    ...mismatch,
    title: "空输入不再回退",
    condition: "未传入配置时。",
    impact: "读取操作会失败。",
    attribution: "amplified",
    rationale,
    evidenceIds: ["before", "after"],
    locations: [{ itemId: "after", startLine: 12, endLine: 13 }],
  };
  const report = stored({ problems: [problem] });
  report.source.items = [
    { ...source("before", path), startLine: 4, endLine: 7, side: "old", version: "base" },
    source("after", path),
  ];
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain(`本次改动加重或暴露了原有问题：${problem.title}`);
  expect(summary).toContain(problem.impact);
  for (const text of [rationale, `${path}:4–7（修改前）`, `${path}:12–13（修改后）`])
    expect((summary + details).split(text)).toHaveLength(2);
  expect(summary).not.toContain(`${path}:1–80`);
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
  expect(unknown.summary).toContain("审查方还需核实：没有读到查询实现。");
  expect(unknown.summary).not.toMatch(/存在不足|存在缺陷/);
});

test("cancelled and failed runs distinguish no result from retained observations", () => {
  const report = stored({ problems: [mismatch] });
  report.status = "cancelled";
  expect(readEvaluation(report).summary).toContain("评价已取消。");
  expect(readEvaluation(report).summary).toContain("以下仅是停止前取得的观察。");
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
  expect(summary).toContain("未取得的材料包括 ranking.ts");
  expect(summary).toContain("只对应当时检查的版本");
});

test("unrelated basenames, added and removed files do not imply a missing head revision", () => {
  const report = stored({
    pending: [
      {
        ...pendingRanking,
        question: "Which codec does the new decoder use?",
        reason: "Need packet-codec, old wire.ts and config.ini to compare snapshots.",
      },
    ],
  });
  report.source.omitted = [
    "codec.test.ts",
    "lib/packet-codec.rs",
    "wire.ts",
    "config.ini",
    "other.ini",
  ];
  report.source.comparisons = [
    {
      kind: "git",
      source: "project",
      base: "base",
      head: "head",
      addedPaths: ["lib/packet-codec.rs"],
      deletedPaths: ["wire.ts"],
    },
  ];
  report.source.items.push({
    ...source("elsewhere", "config.ini"),
    side: "old",
    version: "unrelated",
  });
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain("packet-codec.rs（修改后）");
  expect(summary).toContain("wire.ts（修改前）");
  expect(summary).toContain("config.ini");
  expect(summary).not.toMatch(/other\.ini|config\.ini（修改后）/);
  expect(details).toContain("Which codec does the new decoder use?");
});

test("a completed static review retains supported observations, not approval or uncited praise", () => {
  const report = stored({
    summary: [
      {
        text: "序列化只输出声明的字段。",
        criterionIds: [],
        problemIds: [],
        evidenceIds: ["protocol"],
      },
      { text: "所有负载测试都已通过。", criterionIds: [], problemIds: [], evidenceIds: [] },
    ],
    followUps: [
      {
        id: "follow-up",
        reference: "protocol",
        outcome: "conditional",
        rationale: "只有传入旧格式时才适用。",
        evidenceIds: ["protocol"],
      },
    ],
  });
  report.status = "completed";
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain("序列化只输出声明的字段");
  expect(summary).toContain("未运行代码或测试");
  expect(summary + details).not.toMatch(/负载测试|建议批准|可以合并/);
  expect(details).toContain("只有传入旧格式时才适用");
});

test("opinions and mixed citations stay qualified in both summaries and criterion verdicts", () => {
  const material = "协议声明了输入字段。";
  const comment = "压测全部通过。";
  const mixed = "重试分支已经过线上验证。";
  const concern = "吞吐量下降了一半。";
  const requirement = "所有部署都开启了限流。";
  const report = stored({
    summary: [
      { text: comment, problemIds: [], criterionIds: [], evidenceIds: ["comment"] },
      { text: mixed, problemIds: [], criterionIds: [], evidenceIds: ["protocol", "comment"] },
      { text: material, problemIds: [], criterionIds: [], evidenceIds: ["protocol"] },
    ],
    verdicts: [
      { ...verdict("capacity", "weak", concern), evidenceIds: ["comment", "protocol"] },
      { ...verdict("configuration", "met", requirement), evidenceIds: ["request"] },
      { ...verdict("load", "strong", comment), evidenceIds: ["comment"] },
    ],
  });
  report.status = "completed";
  report.source.items.push(
    { ...source("comment", "PR#issuecomment-42"), role: "opinion" },
    { ...source("request", "PR#description"), role: "requirement" },
  );
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain(`材料中可见：${material}`);
  const [observations, qualified] = details.split("引用了意见或要求，尚待独立核实\n");
  for (const claim of [comment, mixed, concern, requirement]) {
    expect(summary).not.toContain(claim);
    expect(observations).not.toContain(claim);
    expect(qualified).toContain(`• ${claim}`);
  }
});

test("a partial status, a historical omission or an uncited question is not approval advice", () => {
  const report = stored({ pending: [] });
  const result = report.result;
  if (!result) throw new Error("Missing result fixture");
  expect(readEvaluation(report).summary).not.toContain("批准");
  report.source.omitted = ["old.ini", "new.ini"];
  report.source.comparisons = [
    {
      source: "PR",
      kind: "git",
      base: "base",
      head: "head",
      addedPaths: ["new.ini"],
      deletedPaths: ["old.ini"],
    },
  ];
  result.pending = [
    { ...pendingRanking, question: "What did old.ini contain?", reason: "old.ini was deleted." },
  ];
  expect(readEvaluation(report).summary).not.toContain("批准");
  result.pending = [
    { ...pendingRanking, reason: "Need the current version of new.ini.", evidenceIds: [] },
  ];
  expect(readEvaluation(report).summary).not.toContain("批准");
  result.pending = [{ ...pendingRanking, reason: "new.ini was missing.", evidenceIds: ["design"] }];
  expect(readEvaluation(report).summary).not.toContain("批准");
  result.pending = [
    { ...pendingRanking, reason: "Need the current version of new.ini.", evidenceIds: ["design"] },
  ];
  expect(readEvaluation(report).summary).toContain("证据不足以建议批准");
});

test("a head citation does not turn a question about the old reader into a head requirement", () => {
  const report = stored({
    pending: [
      {
        ...pendingRanking,
        question: "What did the old reader.ts return?",
        reason:
          "The current design mentions the old reader.ts but does not specify its return type.",
        evidenceIds: ["design"],
      },
    ],
  });
  report.source.omitted = ["src/reader.ts"];
  report.source.items.push({
    ...source("reader-base", "src/reader.ts"),
    side: "old",
    version: "base",
  });
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain("reader.ts（修改后）");
  expect(summary).not.toContain("批准");
  expect(details).toContain("What did the old reader.ts return?");
});

test("an adequate verdict can record a second CACHE_ROOT uncertainty under the same criterion", () => {
  const emptyRoot = "仍未看到 CACHE_ROOT 为空时是否拒绝请求。";
  const relativeRoot = "CACHE_ROOT 为相对路径时返回哪类错误？";
  const { summary, details } = readEvaluation(
    stored({
      pending: [
        {
          ...pendingRanking,
          criterionId: "paths",
          question: relativeRoot,
          reason: "记录只包含绝对路径示例。",
        },
      ],
      verdicts: [verdict("paths", "adequate", `可见请求校验。；${emptyRoot}`)],
    }),
  );
  expect(summary + details).toContain(emptyRoot);
  expect(summary + details).toContain(relativeRoot);
});

test("preparation can recover the exact omitted revision as context", () => {
  const path = "src/reader.ts";
  const report = stored({
    pending: [
      {
        ...pendingRanking,
        question: "Which format does reader.ts accept?",
        reason: "Need reader.ts.",
      },
    ],
  });
  report.source.omitted = [path];
  report.source.items.push(
    { ...source("old", path), side: "old", version: "base" },
    { ...source("recovered", path), role: "context" },
  );
  expect(readEvaluation(report).summary).toContain("采集时曾未取得 reader.ts");
  report.execution = {
    schema: "lorelum.judge.review-execution/v2",
    id: "review",
    inputIdentity: "input",
    definitionIdentity: "definition",
    instrumentIdentity: "instrument",
    sourceIdentity: "snapshot",
    planIdentity: "plan",
    plannedCount: 1,
    instrument: {
      schema: "lorelum.judge.instrument-profile/v2",
      method: {
        kind: "program",
        checker: { id: "checker" },
        implementationVersion: "1",
        resultProtocolVersion: "2",
        parserVersion: "1",
        runtime: { name: "test", version: "1" },
        repetitions: 1,
      },
    },
    attempts: [
      {
        id: "first",
        index: 0,
        status: "completed",
        evidenceBundle: {
          schema: "lorelum.judge.evidence-bundle/v1",
          items: ["old", "recovered"].map((id) => ({
            schema: "lorelum.judge.evidence-item/v1",
            id,
            status: "present",
            render: { state: "rendered", originalLength: 1, renderedLength: 1 },
          })),
        },
      },
    ],
  };
  const { summary } = readEvaluation(report);
  expect(summary).not.toMatch(/未取得|reader\.ts（修改后）|建议批准/);
  // The first omission was recovered. A later, unmentioned omission is still a real limit.
  report.result!.pending = [];
  report.source.omitted.push("src/remaining.ts");
  report.source.comparisons[0]!.addedPaths = ["src/remaining.ts"];
  const remaining = readEvaluation(report).summary;
  expect(remaining).toContain("未取得的材料包括 remaining.ts（修改后）");
  expect(remaining).not.toContain("reader.ts");
  report.source.items.find((s) => s.id === "recovered")!.version = "other";
  expect(readEvaluation(report).summary).toContain("reader.ts（修改后）");
});
