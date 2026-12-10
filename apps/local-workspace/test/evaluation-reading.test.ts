import { expect, test } from "bun:test";
import type { CodeEvaluationReport, CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";
import { readEvaluation } from "../src/evaluation-reading.js";
import { assessedObservations, readObservations } from "../src/reading-observations.js";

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

function execution(
  attempt: NonNullable<CodeEvaluationReport["execution"]>["attempts"][number],
): NonNullable<CodeEvaluationReport["execution"]> {
  return {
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
    attempts: [attempt],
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

test("a linked contract choice changes the lead and accompanies the finding, not an unrelated release decision", () => {
  const problem = {
    ...mismatch,
    title: "lookupEntry 对空记录抛错而不按约定返回 fallbackEntry",
    condition: "记录没有 payload 时。",
    impact: "lookupEntry 拒绝本应返回 fallbackEntry 的请求。",
    rationale: "现有测试断言抛错，与 spec 的返回约定相反。",
  };
  const decision = {
    id: "choice",
    criterionId: problem.criterionId,
    kind: "author" as const,
    question: "lookupEntry 对空记录应按 spec 返回 fallbackEntry，还是继续抛错？",
    reason: "现有实现和测试选择抛错，需决定是修 lookupEntry 还是改契约与测试。",
    evidenceIds: problem.evidenceIds,
  };
  const independent = {
    ...decision,
    id: "release",
    question: "中间迁移是否已在生产运行？",
    reason: "已经发布的迁移必须保留。",
  };
  const runtime = {
    ...pendingRanking,
    kind: "coverage" as const,
    question: "Windows 上覆盖文件能否成功？",
    reason: "现有测试没有覆盖该交错。",
  };
  const { summary, details } = readEvaluation(
    stored({ problems: [problem], pending: [decision, independent, runtime] }),
  );
  const lead = summary.split("\n")[0]!;
  expect(lead).toContain("契约");
  expect(lead).toContain("运行验证");
  expect(lead).not.toContain("补审");
  expect(summary).toContain(`需要确认或修复\n• 本次改动引入：${problem.title}`);
  expect(summary).toContain(problem.impact);
  expect(summary).not.toContain("低优先级");
  expect(details).toContain(independent.question);
  expect(details).not.toContain("lookupEntry");
});

test("a runtime-only gap calls for verification, not another source review; copy ends with the static scope", () => {
  const platform = {
    ...pendingRanking,
    kind: "coverage" as const,
    question: "有打开的数据库句柄时，Windows 上能否替换文件？",
    reason: "现有测试没有覆盖该交错；若替换被拒绝，发布会失败。",
  };
  const report = stored({ pending: [platform] });
  const legacy =
    "固定 PR 共 62 个变更路径；已完整采集 62 个，正式模型输入完整展示 62 个（修改文件计入新旧两侧）。";
  const { summary, details } = readEvaluation(report, legacy);
  const text = [summary, details].filter(Boolean).join("\n\n");
  expect(text.split("\n")[0]).toContain("验证");
  expect(text).toContain(`需要运行验证\n• ${platform.question}`);
  expect(text).not.toMatch(/建议补审|固定 PR|正式模型输入/);
  expect(text.endsWith("本次仅静态阅读（已覆盖全部 62 个变更文件，未运行代码或测试）。")).toBe(
    true,
  );
  // Seeing every changed file does not mean an external caller was reviewed.
  report.result!.pending = [{ ...platform, reason: "未读取外部调用方，现有测试没有覆盖该交错。" }];
  const incomplete = readEvaluation(report, { total: 62, acquired: 62, visible: 54 });
  expect(incomplete.summary.split("\n")[0]).toContain("补审");
  expect(incomplete.summary + incomplete.details).toContain("完整覆盖 54 个");
  expect(incomplete.summary + incomplete.details).not.toContain("已覆盖全部");
});

test("historical results lead with the limits of the review and relevant missing revisions", () => {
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
  expect(summary.split("\n")[0]).toContain("补审");
  expect(summary + details).not.toContain("批准");
  const scope = summary.split("\n\n").at(-1)!;
  for (const name of ["query-service.ts", "reader.ts", "projection.ts", "metadata.ts（修改后）"])
    expect(scope).toContain(name);
  expect(details).toContain("规格和协议");
  expect(scope).not.toContain("reader.test.ts");
  expect(details.endsWith("本次仅静态阅读，未运行代码或测试。")).toBe(true);
  expect(summary).toContain(mismatch.condition);
  expect(summary).toContain("design.md:55–63");
  expect(details).toContain(pendingRanking.question);
  expect(details).toContain("无法判断旧索引是否会失效");
  expect(details).toContain("如果路由抛出普通错误");
  expect(details).toContain("runtime_unavailable");
  expect(details).toContain("SEMANTIC_INDEX_VERSION");
  expect(details).toContain("未读到 lease 的实现");
  expect(summary + details).not.toContain("缓存测试检查输出中不含路径");
  for (const text of [mismatch.title, mismatch.impact, mismatch.rationale, "design.md:55–63"])
    expect((summary + details).split(text)).toHaveLength(2);
  expect(summary + details).not.toMatch(/有限不足|byte_or_file_limit|正式投影/);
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
  expect(summary).toContain("未取得 reader.ts");
  expect(summary).not.toContain(separateGap);
  expect(details).toContain(separateGap);
  expect((summary + details).split(pendingRanking.question)).toHaveLength(2);
  expect((summary + details).split(pendingRanking.reason)).toHaveLength(2);
  expect(details).toContain("无法确认超时后是否取消游标");
  expect(summary + details).not.toContain(independent);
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
  expect(summary).toContain("未取得 ranking.ts");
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
  expect(summary + details).toContain("Which codec does the new decoder use?");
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
  expect(details.endsWith("本次仅静态阅读，未运行代码或测试。")).toBe(true);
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

test("a recorded request for a missing head revision stays a coverage gap", () => {
  const reason = "Need the current version of new.ini.";
  const report = stored({
    pending: [{ ...pendingRanking, question: "Which encoding is used?", reason }],
  });
  report.source.omitted = ["new.ini"];
  report.source.comparisons[0]!.addedPaths = ["new.ini"];
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain("new.ini（修改后）");
  expect(summary + details).toContain(reason);
  expect(summary + details).not.toContain("批准");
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
  expect(summary + details).toContain("What did the old reader.ts return?");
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
  expect(readEvaluation(report).summary).toContain("src/reader.ts（修改后）：无展示范围记录");
  report.execution = execution({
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
  });
  const { summary } = readEvaluation(report);
  expect(summary).not.toMatch(/未取得|reader\.ts（修改后）|建议批准/);
  // The first omission was recovered. A later, unmentioned omission is still a real limit.
  report.result!.pending = [];
  report.source.omitted.push("src/remaining.ts");
  report.source.comparisons[0]!.addedPaths = ["src/remaining.ts"];
  const remaining = readEvaluation(report).summary;
  expect(remaining).toContain("未取得 src/remaining.ts（修改后）");
  expect(remaining).not.toContain("reader.ts");
  report.source.items.find((s) => s.id === "recovered")!.version = "other";
  expect(readEvaluation(report).summary).toContain("reader.ts（修改后）");
});

test("the default reading keeps a singly linked author paragraph with the evidence for that finding", () => {
  const advice = "先核对此字段是否仍有旧调用方。若有，保持两种格式兼容。";
  const entry = {
    text: advice,
    criterionIds: [],
    problemIds: [mismatch.id],
    evidenceIds: ["harness"],
  };
  const report = stored({ problems: [mismatch], summary: [entry] });
  const { summary } = readEvaluation(report);
  for (const text of [
    advice,
    mismatch.rationale,
    mismatch.condition,
    mismatch.impact,
    "design.md:55–63",
  ])
    expect(summary.split(text)).toHaveLength(2);

  // A second, conflicting paragraph isn't a reason to choose a fix for the author.
  report.result!.summary.push({ ...entry, text: "不再兼容旧格式。" });
  const ambiguous = readEvaluation(report);
  expect(ambiguous.summary + ambiguous.details).not.toMatch(/旧调用方|不再兼容旧格式/);
  expect(ambiguous.summary).toContain(mismatch.rationale);
});

test("a separate concern on the same criterion survives; repeated questions keep each premise once", () => {
  const constraint = "另一条入口在断线后没有保存偏移量。";
  const question = "恢复连接时能否继续？";
  const first = "只看到写入流程。";
  const second = "恢复入口属于下游。";
  const report = stored({
    problems: [mismatch],
    verdicts: [{ ...verdict(mismatch.criterionId, "weak", constraint), evidenceIds: ["resume"] }],
    pending: [first, second].map((reason, i) => ({
      ...pendingRanking,
      id: `q${i}`,
      question,
      reason,
    })),
    summary: [
      { text: `${question}\n${first}`, criterionIds: [], problemIds: [], evidenceIds: ["design"] },
    ],
  });
  report.source.items.push(source("resume", "resume.ts"));
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain(constraint);
  for (const text of [question, first, second])
    expect((summary + details).split(text)).toHaveLength(2);
});

test("a comment cited alongside code is a reported finding, not an independently established change", () => {
  const report = stored({
    problems: [{ ...mismatch, evidenceIds: [...mismatch.evidenceIds, "comment"] }],
  });
  report.status = "completed";
  report.source.items.push({ ...source("comment", "PR#comment"), role: "opinion" });
  const { summary, details } = readEvaluation(report);
  expect(summary).not.toMatch(/发现了具体问题|未确认有本次新增|成功\/失败状态名/);
  expect(details).toContain("有待独立核实的发现");
  expect(details).toContain(mismatch.title);
  expect(details).toContain("PR#comment");
});

test("only assessed entries survive a rejected finding and only as a local observation", () => {
  const rejected = "Discarded byte counter";
  const dependent = "This conclusion depends on discarded-counter.";
  const independent = "The shared validator trims the input.";
  const report = stored({
    problems: [mismatch],
    pending: [{ ...pendingRanking, criterionId: mismatch.criterionId }],
    verdicts: [verdict(mismatch.criterionId, "weak", dependent)],
    summary: [independent, dependent].map((text) => ({
      text,
      evidenceIds: ["protocol"],
      problemIds: [],
      criterionIds: [],
    })),
  });
  const attempt = execution({
    id: "first",
    index: 0,
    status: "partial",
    result: report.result!,
    verdicts: report.result!.verdicts,
    evidenceBundle: {
      schema: "lorelum.judge.evidence-bundle/v1",
      items: report.source.items.map((source) => ({
        id: source.id,
        schema: "lorelum.judge.evidence-item/v1",
        status: "present",
        contentIdentity: source.contentIdentity,
        render: { state: "rendered", originalLength: 80, renderedLength: 80 },
      })),
    },
    issues: [
      {
        code: "report_mismatch",
        path: "$.problems[1].attribution",
        message: "untrusted diagnostic",
      },
    ],
    rawResult: { problems: [{}, { id: "discarded-counter", title: rejected }] },
  });
  report.execution = attempt;
  expect(readEvaluation(report).summary).toContain("没有形成可信的结论");
  const projected = assessedObservations(report)!;
  expect(projected.status).toBe("failed");
  const issues = attempt.attempts[0].issues!;
  const text = readObservations(projected.observations, issues);
  expect(text).toContain("这是部分评价");
  expect(text).toContain("design.md:55–63（修改后）");
  expect(text).toContain(independent);
  expect(text).toContain(pendingRanking.question);
  expect(text).not.toContain("已定位的问题");
  for (const leaked of [dependent, rejected, "untrusted diagnostic"])
    expect(text).not.toContain(leaked);

  report.result!.pending = [];
  const items = attempt.attempts[0].evidenceBundle!.items;
  items.push({
    ...items[0]!,
    id: "disagrees",
    status: "contradiction",
    conflictsWith: ["protocol"],
  });
  const conflicted = assessedObservations(report)!.observations.find((entry) =>
    entry.text.includes(mismatch.title),
  );
  expect(conflicted?.kind).toBe("conditional");
  expect(conflicted?.text).toContain("存在冲突");
  items[0]!.render = { state: "withheld", originalLength: 80, renderedLength: 0 };
  const withheld = assessedObservations(report);
  expect(withheld?.observations.some((entry) => entry.text.includes(mismatch.title))).toBe(false);

  report.result = { ...report.result!, problems: [] };
  expect(assessedObservations(report)).toBeUndefined();
  delete report.result;
  expect(assessedObservations(report)).toBeUndefined();
  expect(readEvaluation(report).summary).toContain("没有形成评价结果");
});

test("legacy notes and uncited projected findings do not acquire a confirmed location", () => {
  const text = readObservations(
    [
      { text: "Legacy note", citations: [{ evidenceId: "a", location: "input.ts:8" }] },
      { text: "Unlocated claim", kind: "finding", citations: [] },
      { text: "p2 caused a regression.", citations: [] },
      { text: "p20 remains open.", citations: [] },
    ],
    [{ code: "report_mismatch", path: "$.problems[1].locations", message: "invalid" }],
  );
  expect(text).not.toContain("已定位的问题");
  expect(text).toContain("其他局部观察\n• Legacy note");
  expect(text).toContain("条件或依据仍待核实\n• Unlocated claim");
  expect(text).not.toContain("p2 caused a regression");
  expect(text).toContain("p20 remains open");
});

test("post-review source excerpts stay in the coverage record beside the unanswered question", () => {
  const line = "补读记录：src/read.ts:42（修改前，base） <script>old input</script>";
  const report = stored({ pending: [pendingRanking] });
  report.limitations.push(line);
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain(pendingRanking.question);
  expect(summary).not.toContain(line);
  expect(details).toContain(`正式评价后的补读范围\n• ${line}`);
});

test("only a recorded author decision leaves the reviewer's evidence queue", () => {
  const author = "旧消费者还需要兼容多久？";
  const coverage = "没有检查桌面客户端。";
  const report = stored({
    pending: [
      { ...pendingRanking, kind: "author", question: author, reason: "发布期限不在代码中。" },
      { ...pendingRanking, id: "reader", kind: "evidence" },
      {
        ...pendingRanking,
        id: "desktop",
        kind: "coverage",
        question: coverage,
        reason: "本轮只读后端。",
      },
    ],
  });
  const { summary, details } = readEvaluation(report);
  expect(summary).toContain(pendingRanking.question);
  expect(summary).not.toContain(author);
  expect(details).toContain(`需要作者决定的事项\n• ${author}`);
  expect(details).toContain(`还需核实\n• ${coverage}`);
});

test("a consumer decision and an observed cost precede a repeated low-priority migration", () => {
  const head = "1234567890abcdef".repeat(2) + "00000000";
  const question = "读取队列用批次数还是包数判断游标是否有效？";
  const impact = "如果把批次数和包数比较，多包批次会导致有效游标失效。";
  const cost = "collectRows 把所有行读入内存，实际调用频率尚不清楚。";
  const check = "执行器是否把同一批的准备和发布放进一个事务，还有哪些旁路写入？";
  const finding = {
    ...mismatch,
    title: "过渡迁移重复重建队列",
    condition: "只运行第一步时。",
    impact: "旧队列无法接受新数据。",
    rationale: "新旧约束使用不同的标签。",
    locations: [],
  };
  const advice = "如果尚未部署，建议合并迁移。";
  const report = stored({
    problems: [finding],
    pending: [
      {
        ...pendingRanking,
        criterionId: "atomicity",
        kind: "coverage",
        question: check,
        reason: "执行器未展示。",
      },
      { ...pendingRanking, id: "consumer", kind: "evidence", question, reason: impact },
    ],
    summary: [
      {
        problemIds: [finding.id],
        criterionIds: [],
        evidenceIds: ["design"],
        text: `${finding.title}\n${finding.condition}${finding.impact}\n${advice}\n验证方式：制造迁移中断。`,
      },
    ],
    verdicts: [
      verdict("cost", "adequate", `写入大小有上限；但${cost}`),
      verdict("contract", "adequate", "类型和解析一致，检查范围内没有看到分歧。"),
      verdict(
        "atomicity",
        "unknown",
        "design.md 第 80 行之后未展示，执行器是否把准备和发布放进一个事务也未显示，重放能否恢复游标仍未确定。",
      ),
    ],
  });
  report.source.omitted = ["doc/queue-format.md"];
  report.source.comparisons[0]!.head = head;
  for (const s of report.source.items) s.version = head;
  const { summary, details } = readEvaluation(report);
  const text = summary + details;
  expect(summary.split("\n")[0]).toContain("暂不建议合并");
  for (const evidence of [question, impact, "queue-format.md", "第 80 行之后未展示", cost]) {
    expect(summary).toContain(evidence);
    expect(summary.indexOf(evidence)).toBeLessThan(summary.indexOf(finding.title));
  }
  for (const once of [finding.title, finding.impact, finding.rationale, check, advice, cost])
    expect(text.split(once)).toHaveLength(2);
  expect(text).not.toMatch(
    /没有看到分歧|制造迁移中断|写入大小有上限|准备和发布放进一个事务也未显示/,
  );
  expect(details).toContain("重放能否恢复游标");
  expect(text).not.toContain(head);
  expect(text).toContain(head.slice(0, 8));
  for (const s of report.source.items) expect(text).toContain(s.path);
});

test("show the linked supplemental answer with its quoted lines and retain independent questions", () => {
  const question = "重放端用事件数还是段数检查序号？";
  const why = "如果按事件数比较，拆段会导致重放失败。";
  const read = { path: "src/resume.ts", side: "new" as const, startLine: 31, endLine: 32 };
  const other = "归档读取也使用这个分支吗？";
  const report = stored({
    pending: [
      { ...pendingRanking, id: "resume", kind: "evidence", question, reason: why, read },
      {
        ...pendingRanking,
        id: "archive",
        kind: "evidence",
        question: other,
        reason: "归档入口另有实现。",
      },
    ],
  });
  const quote = "return state.parts === segmentCount;";
  const item = {
    ...source("consumer", read.path),
    startLine: 31,
    endLine: 31,
    complete: false,
    text: quote,
  };
  report.evidenceRecovery = {
    pendingId: "resume",
    formalInputIdentity: "input",
    planIdentity: "plan",
    sourceIdentity: "supplement",
    item,
  };
  const partial = readEvaluation(report);
  expect(partial.summary).toContain("暂不建议合并");
  expect(partial.summary).toContain(why);
  expect(partial.summary).not.toContain("已补读");
  const interpretation = "重放分支按段数比较。";
  report.evidenceRecovery.requestIdentity = "recheck";
  report.evidenceRecovery.responseIdentity = "answer";
  report.evidenceRecovery.observation = { interpretation, quote, startLine: 31, endLine: 31 };
  report.limitations.push(`补读记录：${question} — ${interpretation} ${quote}`);
  for (const explanation of [interpretation, "该分支按段数比较，归档分支仍无法确认。"]) {
    report.evidenceRecovery.observation.interpretation = explanation;
    const { summary, details } = readEvaluation(report);
    for (const once of [question, explanation, quote, other])
      expect((summary + details).split(once)).toHaveLength(2);
    expect(summary).toContain("src/resume.ts:31");
    expect(summary).not.toMatch(/暂不建议合并|已解决/);
    expect(summary + details).not.toContain("补查 src/resume.ts");
  }
});
