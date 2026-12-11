import { expect, test } from "bun:test";
import type { CodeEvaluationReport, CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";
import { readEvaluation } from "../src/evaluation-reading.js";
import { type ObservationBrief, observationText } from "../src/reading-observation-brief.js";
import { assessedObservations, readObservations } from "../src/reading-observations.js";

type Result = NonNullable<CodeEvaluationReport["result"]>;
type Attempt = NonNullable<CodeEvaluationReport["execution"]>["attempts"][number];

function source(id: string, path: string, overrides: Partial<CodeSourceItem> = {}): CodeSourceItem {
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
    ...overrides,
  };
}

const problem: CodeProblem = {
  id: "config",
  criterionId: "behavior",
  title: "An absent configuration no longer falls back.",
  condition: "When the caller has not provided a configuration.",
  impact: "The read fails before opening the data file.",
  rationale: "The new branch destructures the argument before applying the default.",
  severity: "medium",
  attribution: "amplified",
  locations: [{ itemId: "after", startLine: 55, endLine: 63 }],
  evidenceIds: ["after", "before"],
};
const pending: Result["pending"][number] = {
  id: "caller",
  criterionId: "behavior",
  kind: "evidence",
  question: "Does the batch caller supply a configuration?",
  reason: "The caller was outside the collected material.",
  evidenceIds: ["after"],
};

function stored(result: Partial<Result> = {}): CodeEvaluationReport & { result: Result } {
  return {
    schema: "lorelum.judge.code-evaluation-report/v1",
    rendererVersion: "lorelum.judge.code-report-renderer/v7",
    id: "review",
    request: "Review this change",
    status: "completed",
    sourceIdentity: "snapshot",
    source: {
      schema: "lorelum.judge.source-snapshot/v1",
      items: [
        source("after", "src/reader.ts"),
        source("before", "src/reader.ts", {
          side: "old",
          version: "base",
          startLine: 13,
          endLine: 22,
          complete: false,
        }),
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
      verdicts: [],
      summary: [],
      problems: [],
      pending: [],
      followUps: [],
      ...result,
    },
  };
}

function verdict(value: Result["verdicts"][number]["verdict"], rationale: string) {
  return {
    schema: "lorelum.judge.verdict/v1" as const,
    criterionId: "behavior",
    verdict: value,
    rationale,
    evidenceIds: ["after"],
  };
}

function recordAttempt(
  report: CodeEvaluationReport & { result: Result },
  overrides: Partial<Attempt> = {},
) {
  const attempt: Attempt = {
    id: "first",
    index: 0,
    status: "partial",
    result: report.result,
    verdicts: report.result.verdicts,
    evidenceBundle: {
      schema: "lorelum.judge.evidence-bundle/v1",
      items: report.source.items.map(({ id, contentIdentity }) => ({
        id,
        schema: "lorelum.judge.evidence-item/v1",
        status: "present",
        contentIdentity,
        render: { state: "rendered", originalLength: 80, renderedLength: 80 },
      })),
    },
    ...overrides,
  };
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
    attempts: [attempt],
  };
  return attempt;
}

function text(reading: ObservationBrief | string) {
  return typeof reading === "string" ? reading : observationText(reading);
}

function section(reading: ObservationBrief | string, heading: string) {
  return typeof reading === "string"
    ? undefined
    : reading.sections.find((part) => part.heading === heading)?.entries.join("\n");
}

test("copy preserves conditions, impact, basis and both revisions for a changed finding", () => {
  const existing = {
    ...problem,
    id: "old",
    title: "Old configuration error",
    attribution: "pre_existing",
    severity: "high",
  } as const;
  const report = stored({ problems: [existing, problem] });
  const reading = readEvaluation(report, { total: 4, acquired: 4, visible: 3 });
  const finding = section(reading, "已定位的问题（限于所列条件和材料）");
  for (const part of [
    `本次改动加重或暴露了原有问题：${problem.title}`,
    problem.condition,
    problem.impact,
    problem.rationale,
    "src/reader.ts:55–63（修改后）",
    "src/reader.ts:13–22（修改前）",
  ])
    expect(finding).toContain(part);
  expect(finding).not.toContain(existing.title);
  expect(section(reading, "其他问题（与本次改动的关系见归因）")).toContain(
    `改动前已存在：${existing.title}`,
  );
  expect(text(reading).split("\n\n").at(-1)).toBe(
    "本次仅静态阅读（4 个变更文件中完整覆盖 3 个，未运行代码或测试）。",
  );
});

test("full and locally assessed results use the same ownership and retain verdict prose intact", () => {
  const author = {
    ...pending,
    id: "author",
    kind: "author" as const,
    question: "Will the previous format remain supported?",
  };
  const coverage = {
    ...pending,
    id: "scope",
    kind: "coverage" as const,
    question: "Windows was outside the review.",
  };
  const ordinary = {
    ...pending,
    id: "old",
    question: "Author decision: is the reader called via a task?",
  };
  const rationale =
    "The fast path handles empty input. However, the slow path scans every row. Peak memory is unknown.";
  const report = stored({
    problems: [problem],
    pending: [pending, author, coverage, ordinary],
    verdicts: [verdict("adequate", rationale)],
    summary: [
      {
        text: "Retelling of the finding.",
        problemIds: [problem.id],
        criterionIds: [],
        evidenceIds: ["after"],
      },
    ],
  });
  const counts = { total: 4, acquired: 4, visible: 3 };
  const full = readEvaluation(report, counts);
  report.status = "partial";
  const attempt = recordAttempt(report, {
    issues: [{ code: "report_mismatch", path: "$.summary[1].evidenceIds", message: "rejected" }],
  });
  const local = readObservations(
    assessedObservations(report)!.observations,
    attempt.issues!,
    undefined,
    counts,
  );
  expect(typeof full).not.toBe("string");
  expect(typeof local).not.toBe("string");
  expect((local as ObservationBrief).sections).toEqual((full as ObservationBrief).sections);
  expect(section(local, "已定位的问题（限于所列条件和材料）")).toContain(problem.title);
  expect(section(local, "需要作者决定")).toContain(author.question);
  expect(section(local, "需要作者决定")).not.toContain(ordinary.question);
  expect(section(local, "尚未覆盖")).toContain(coverage.question);
  expect(section(local, "审查方还需核实")).toContain(ordinary.question);
  expect(section(local, "审查观察")).toContain(rationale);
  expect(section(local, "需要关注的评价项")).toBeUndefined();
  expect(text(local)).not.toContain("Retelling of the finding.");
  expect(text(local).split("\n\n")[0]).toContain("这是部分评价。");
  expect(text(local).split("\n\n").at(-1)).toBe((full as ObservationBrief).notes.at(-1));
});

test("a mixed source never establishes an otherwise located claim about the change", () => {
  const report = stored({
    problems: [{ ...problem, evidenceIds: [...problem.evidenceIds, "opinion"] }],
    summary: [
      {
        text: "All tests passed in production.",
        problemIds: [],
        criterionIds: [],
        evidenceIds: ["after", "opinion"],
      },
      { text: "Uncited praise.", problemIds: [], criterionIds: [], evidenceIds: [] },
    ],
    verdicts: [
      { ...verdict("weak", "Deployment latency regressed."), evidenceIds: ["requirement"] },
    ],
  });
  report.source.items.push(
    source("opinion", "PR#comment", { role: "opinion" }),
    source("requirement", "PR#description", { role: "requirement" }),
  );
  const reading = readEvaluation(report);
  const qualified = section(reading, "依据或条件仍待核实");
  for (const part of [
    problem.title,
    "All tests passed",
    "Deployment latency regressed",
    "PR#comment",
    "PR#description",
  ])
    expect(qualified).toContain(part);
  expect(qualified?.match(/引用了意见或要求，尚待独立核实/g)).toHaveLength(3);
  expect(section(reading, "已定位的问题（限于所列条件和材料）")).toBeUndefined();
  expect(section(reading, "需要关注的评价项")).toBeUndefined();
  expect(text(reading)).not.toMatch(/Uncited praise|建议批准|可以合并/);
});

test("only assessed entries survive a rejected finding, and conflicts and withheld material stay qualified", () => {
  const rejected = "Discarded byte counter";
  const dependent = "This conclusion depends on discarded-counter.";
  const independent = "The shared validator trims the input.";
  const report = stored({
    problems: [problem],
    pending: [pending],
    verdicts: [verdict("weak", dependent)],
    summary: [independent, dependent, `The ${rejected} proves a regression.`].map((text) => ({
      text,
      evidenceIds: ["before"],
      problemIds: [],
      criterionIds: [],
    })),
  });
  report.status = "partial";
  const attempt = recordAttempt(report, {
    issues: [
      {
        code: "report_mismatch",
        path: "$.problems[1].attribution",
        message: "untrusted diagnostic",
      },
    ],
    rawResult: { problems: [problem, { id: "discarded-counter", title: rejected }] },
  });
  expect(text(readEvaluation(report))).toContain("没有形成可信的结论");
  const projected = assessedObservations(report)!;
  expect(projected.status).toBe("failed");
  const body = text(readObservations(projected.observations, attempt.issues!));
  for (const part of [
    problem.title,
    "src/reader.ts:55–63（修改后）",
    independent,
    pending.question,
  ])
    expect(body).toContain(part);
  for (const leaked of [dependent, rejected, "untrusted diagnostic"])
    expect(JSON.stringify(projected)).not.toContain(leaked);

  attempt.evidenceBundle!.items.push({
    ...attempt.evidenceBundle!.items[0]!,
    id: "disagrees",
    status: "contradiction",
    conflictsWith: ["after"],
  });
  const conflicted = readObservations(assessedObservations(report)!.observations, attempt.issues!);
  expect(section(conflicted, "依据或条件仍待核实")).toContain(
    `所引材料存在冲突，尚待核实。\n本次改动加重或暴露了原有问题：${problem.title}`,
  );
  expect(section(conflicted, "已定位的问题（限于所列条件和材料）")).toBeUndefined();
  attempt.evidenceBundle!.items[0]!.render = {
    state: "withheld",
    originalLength: 80,
    renderedLength: 0,
  };
  const withheld = text(
    readObservations(assessedObservations(report)!.observations, attempt.issues!),
  );
  expect(withheld).toContain(independent);
  expect(withheld).not.toContain(problem.title);
  report.result = { ...report.result, problems: [] };
  expect(assessedObservations(report)).toBeUndefined();
});

test("a supplemental excerpt stays with its open evidence question and its version", () => {
  const read = { path: "src/caller.ts", side: "new" as const, startLine: 31, endLine: 32 };
  const other = {
    ...pending,
    id: "archive",
    question: "What does the archive caller supply?",
    reason: "The archive caller is not visible in the fixed snapshot.",
  };
  const report = stored({ pending: [{ ...pending, read }, other] });
  const quote = "  return openBatch(configuration);\n";
  report.evidenceRecovery = {
    pendingId: pending.id,
    formalInputIdentity: "input",
    planIdentity: "plan",
    sourceIdentity: "supplement",
    item: source("caller", read.path, { startLine: 31, endLine: 31, complete: false, text: quote }),
  };
  expect(text(readEvaluation(report))).toContain("补查 src/caller.ts:31–32（修改后）");
  const interpretation = "The batch caller passes configuration directly.";
  report.evidenceRecovery.requestIdentity = "recheck";
  report.evidenceRecovery.responseIdentity = "answer";
  report.evidenceRecovery.observation = { interpretation, quote, startLine: 31, endLine: 31 };
  report.limitations.push(`补读记录：${pending.question} — ${interpretation}`);
  const reading = readEvaluation(report);
  const questions = section(reading, "审查方还需核实");
  for (const once of [pending.question, pending.reason, other.question, interpretation, quote]) {
    expect(questions).toContain(once);
    expect(text(reading).split(once)).toHaveLength(2);
  }
  expect(questions).toContain("已补读 src/caller.ts:31（修改后，head）");
  expect(text(reading)).not.toContain("补查 src/caller.ts");
});

test("a saved legacy coverage sentence and freshness limitations stay visible for an incomplete report", () => {
  const report = stored({ pending: [pending] });
  report.status = "partial";
  report.source.omitted = ["src/caller.ts"];
  report.source.comparisons[0]!.addedPaths = ["src/caller.ts"];
  report.source.consistent = false;
  report.limitations.push("补读记录：src/caller.ts（修改后）未读取。");
  const legacy =
    "固定 PR 共 62 个变更路径；已完整采集 62 个，正式模型输入完整展示 62 个（修改文件计入新旧两侧）。";
  const body = text(readEvaluation(report, legacy));
  expect(body).toContain("未取得 src/caller.ts（修改后）");
  expect(body).toContain("只对应当时检查的版本");
  expect(body).toContain("补读记录：src/caller.ts（修改后）未读取。");
  expect(body.split("\n\n").at(-1)).toBe(
    "本次仅静态阅读（已覆盖全部 62 个变更文件，未运行代码或测试）。",
  );
});

test("a stopped review labels retained observations and distinguishes absent results", () => {
  const report: CodeEvaluationReport = stored({ problems: [problem] });
  report.status = "cancelled";
  expect(text(readEvaluation(report)).split("\n\n")[0]).toBe(
    "评价已取消。以下仅是停止前取得的观察。",
  );
  expect(text(readEvaluation(report))).toContain(problem.impact);
  delete report.result;
  expect(readEvaluation(report)).toContain("评价已取消。没有形成评价结果");
  report.status = "failed";
  expect(readEvaluation(report)).toContain("评价未完成。没有形成评价结果");
  report.issues.push({ code: "timeout", message: "超时" });
  expect(readEvaluation(report)).toContain("评价超时。没有形成评价结果");
});
