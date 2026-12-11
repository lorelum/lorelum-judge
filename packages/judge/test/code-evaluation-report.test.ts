import { expect, test } from "bun:test";
import { validateCodeEvaluationReport, validateReviewExecutionV2 } from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import { CODE_REPORT_RENDERER_VERSION, evaluateCode, renderCodeEvaluation } from "../src/index.js";
import { evaluatedResponse, method, preparation } from "./code-evaluation.fixtures.js";

test("findings at one location share metadata and only share identical explanations", async () => {
  const evaluation = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items; }" },
      requirements: ["最多返回 20 条"],
    },
    {
      model: {
        async generate(request) {
          const response = request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request);
          return { kind: "message", content: JSON.stringify(response) };
        },
      },
      method,
      limits: { maxContextRounds: 0 },
    },
  );
  if (!evaluation.ok) throw new Error(JSON.stringify(evaluation.issues));
  const result = evaluation.value.result;
  const found = result?.problems[0];
  const support = evaluation.value.source.items.find((item) => item.role === "requirement");
  if (!result || !found || !support) throw new Error("expected the list finding and requirement");
  const extra = ["api-contract", "consumer", "previous-behavior"].map((path) => ({
    ...support,
    id: `support:${path}`,
    path,
  }));
  const original: typeof found = {
    ...found,
    evidenceIds: [...found.evidenceIds, support.id, ...extra.map((item) => item.id)],
  };
  const duplicate = { ...original, id: "same", title: "未应用条数上限", criterionId: "behavior" };
  const separate = {
    ...found,
    id: "distinct",
    title: "返回数组仍可被调用方修改",
    condition: "调用方修改返回值",
    impact: "原数组随之变化",
    rationale: "返回值和输入指向同一数组。",
  };
  const text = renderCodeEvaluation({
    ...evaluation.value,
    source: { ...evaluation.value.source, items: [...evaluation.value.source.items, ...extra] },
    result: {
      ...result,
      problems: [original, duplicate, separate].map((p) => ({ ...p, attribution: "undetermined" })),
      verdicts: result.verdicts.map((v) => ({
        ...v,
        rationale: v.criterionId === original.criterionId ? original.rationale : "此项另有依据。",
      })),
    },
  });
  for (const field of [
    original.rationale,
    separate.rationale,
    "代码片段第 1 行",
    "引用资料：代码片段",
    "补充依据：用户明确要求、api-contract、consumer、previous-behavior",
    "尚不能确定是否由本次变更引入",
    "此项另有依据。",
  ])
    expect(text.split(field)).toHaveLength(2);
  for (const p of [original, duplicate, separate]) expect(text).toContain(p.title);
  const findings = text.split("## 标准与要求对照")[0];
  expect(findings).not.toContain(support.id);
  expect(findings).not.toContain("补充依据：代码片段");
  expect(findings).not.toContain("用户明确要求第");
  expect(findings?.split(`### ${separate.title}`)[1]).not.toContain("补充依据");
  expect(text).toContain(separate.condition);
  expect(text).toContain(separate.impact);
});

test("new-file attribution requires reader-established absence, not merely a new-side assertion", async () => {
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      const response = evaluatedResponse(request);
      for (const problem of response.problems) problem.attribution = "introduced";
      return { kind: "message", content: JSON.stringify(response) };
    },
  };
  const added = await evaluateCode(
    {
      target: {
        kind: "comparison",
        old: [],
        new: [{ path: "new.ts", text: "function list(items) { return items; }" }],
      },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  const unproven = await evaluateCode(
    {
      target: {
        kind: "files",
        files: [{ path: "new.ts", text: "function list(items) { return items; }" }],
      },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!added.ok) throw new Error(JSON.stringify(added.issues));
  if (!unproven.ok) throw new Error(JSON.stringify(unproven.issues));
  expect(added.value.status).toBe("completed");
  expect(added.value.result?.problems[0]?.attribution).toBe("introduced");
  const found = added.value.result?.problems[0];
  if (!found || !added.value.result) throw new Error("expected a validated finding");
  const report = renderCodeEvaluation({
    ...added.value,
    result: {
      ...added.value.result,
      problems: [
        {
          ...found,
          id: "context",
          title: "调用方的旧行为尚未核实归因",
          attribution: "undetermined",
        },
        found,
      ],
    },
  });
  const [findings, context] = report.split("## 尚未确认由本次变更新增或加重的问题");
  expect(findings).toContain(found.title);
  expect(findings).not.toContain("调用方的旧行为尚未核实归因");
  expect(context).toContain("调用方的旧行为尚未核实归因");
  expect(unproven.value.status).toBe("partial");
  expect(unproven.value.result?.problems).toEqual([]);
});

test("the full report groups repeated limits and preserves the detailed snapshot", async () => {
  const files = Array.from({ length: 20 }, (_, index) => ({
    path: `dir/file-${index}.ts`,
    text: `export const value = ${index};\n`,
  }));
  files.push({ path: "large.ts", text: "x".repeat(100) });
  const model: ModelPort = {
    async generate(request) {
      return {
        kind: "message",
        content: JSON.stringify(
          request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request),
        ),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "files", files } },
    { model, method, sources: { limits: { maxFiles: 4, maxFileBytes: 64 } } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(result.value.rendererVersion).toBe(CODE_REPORT_RENDERER_VERSION);
  expect(result.value.source.omitted).toHaveLength(17);
  expect(result.value.issues.filter((issue) => issue.code === "byte_or_file_limit")).toHaveLength(
    16,
  );
  expect(result.text.match(/byte_or_file_limit/g)).toHaveLength(1);
  expect(result.text).toContain("（16 条记录）");
  expect(result.text).toContain("file_limit — 单个文件超过读取字节上限。");
  expect(result.text).toContain("未覆盖的来源条目共 17 项");
  const scope = result.text.split("## 检查范围与限制")[1];
  expect(scope).toContain("4 个目标路径，4 项材料，共 4 行");
  expect(scope).not.toContain("dir/file-");
  expect(scope).not.toContain("large.ts");
  expect(renderCodeEvaluation(result.value)).toBe(result.text);
  const restricted = structuredClone(result.value);
  const item = restricted.source.items.find((entry) => entry.role === "target");
  if (!item || !restricted.execution) throw new Error("expected recorded target and execution");
  restricted.execution.shownLines = { [item.id]: [] };
  expect(renderCodeEvaluation(restricted)).toContain("仅展示选定行 1 项");
  expect(renderCodeEvaluation(restricted)).toContain("完整可见 3 行");
  const verdict = restricted.result?.verdicts[0];
  if (!verdict) throw new Error("expected a recorded verdict");
  verdict.evidenceIds = restricted.source.items.map((source) => source.id);
  const citations = renderCodeEvaluation(restricted).split("引用资料：")[1]?.split("\n")[0];
  expect(citations).toBe("dir/file-0.ts、dir/file-1.ts、dir/file-2.ts等 4 处来源");
});

test("criterion order does not reject complete or partial results, but changed rationale still does", async () => {
  for (const invalidLocation of [false, true]) {
    const model: ModelPort = {
      async generate(request) {
        if (request.messages[0]?.content.includes("You prepare"))
          return { kind: "message", content: JSON.stringify(preparation) };
        const response = evaluatedResponse(request, invalidLocation);
        response.verdicts.reverse();
        return { kind: "message", content: JSON.stringify(response) };
      },
    };
    const result = await evaluateCode(
      {
        target: { kind: "snippet", text: "function list(items) { return items; }" },
        requirements: ["最多返回 20 条"],
      },
      { model, method, limits: { maxContextRounds: 0 } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.status).toBe(invalidLocation ? "partial" : "completed");
    expect(
      Object.fromEntries(
        result.value.result?.verdicts.map((verdict) => [verdict.criterionId, verdict.verdict]) ??
          [],
      ),
    ).toEqual({ behavior: "weak", "explicit-1": "unmet" });
    if (!result.value.execution || !result.value.plan)
      throw new Error("missing completed preparation or execution");
    const corrupted = structuredClone(result.value.execution);
    const verdict = corrupted.attempts[0]?.result?.verdicts[0];
    if (!verdict) throw new Error("missing result verdict");
    verdict.rationale = "Changed independently of the measurement.";
    expect(validateReviewExecutionV2(corrupted, result.value.plan, result.value.source).ok).toBe(
      false,
    );
  }
});

test("record validation cannot promote unknown or insufficient judgments to a completed report", async () => {
  for (const judgment of ["unknown", "insufficient"]) {
    const model: ModelPort = {
      async generate(request) {
        if (request.messages[0]?.content.includes("You prepare"))
          return { kind: "message", content: JSON.stringify(preparation) };
        const response = evaluatedResponse(request);
        return {
          kind: "message",
          content: JSON.stringify({
            ...response,
            verdicts: response.verdicts.map((verdict) => ({
              ...verdict,
              verdict: judgment,
              evidenceIds: [],
              rationale: "必要的调用条件尚不可获得。",
            })),
          }),
        };
      },
    };
    const result = await evaluateCode(
      { target: { kind: "snippet", text: "export const value = 1;" } },
      { model, method, limits: { maxContextRounds: 0 } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.execution?.attempts[0]?.status).toBe("completed");
    expect(result.value.status).toBe("partial");
    const changed = structuredClone(result.value);
    changed.limitations = [];
    expect(validateCodeEvaluationReport(changed).ok).toBe(true);
    changed.status = "completed";
    expect(validateCodeEvaluationReport(changed).ok).toBe(false);
  }
});

test("explanatory text does not change completion of otherwise completed facts", async () => {
  const model: ModelPort = {
    async generate(request) {
      return {
        kind: "message",
        content: JSON.stringify(
          request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request),
        ),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "export const value = 1;" } },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("completed");
  const annotated = structuredClone(result.value);
  annotated.limitations = ["宿主补充说明，不是未完成或停止事实。"];
  expect(validateCodeEvaluationReport(annotated).ok).toBe(true);
  expect(renderCodeEvaluation(annotated)).toContain("宿主补充说明，不是未完成或停止事实。");
});

test("one missing criterion produces one assessment diagnostic", async () => {
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return {
          kind: "message",
          content: JSON.stringify({
            ...preparation,
            standards: ["behavior", "boundaries"],
            excluded: preparation.excluded.filter((entry) => entry.id !== "boundaries"),
          }),
        };
      const response = evaluatedResponse(request);
      return {
        kind: "message",
        content: JSON.stringify({
          ...response,
          verdicts: response.verdicts.filter((verdict) => verdict.criterionId !== "boundaries"),
        }),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "export const value = 1;" } },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(
    result.value.execution?.attempts[0]?.issues?.filter(
      (issue) => issue.code === "missing_verdict",
    ),
  ).toHaveLength(1);
  expect(result.value.result?.verdicts.map((verdict) => verdict.criterionId)).toEqual(["behavior"]);
});
