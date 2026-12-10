import { expect, test } from "bun:test";
import type { CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";
import { renderFinding } from "../src/reading-finding.js";

function item(path: string, text: string): CodeSourceItem {
  return {
    id: path,
    path,
    text,
    role: "target",
    side: "new",
    version: "a",
    contentIdentity: path,
    startLine: 10,
    endLine: 9 + text.split("\n").length,
    complete: false,
    provenance: "git",
  };
}
const note = item("guide.md", "response:\nmode: fast\nmode: slow");
const type = item(
  "wire.ts",
  'export type PacketReply =\n  | {\n readonly mode: "a";\n }\n  | {\n readonly mode: "b";\n };',
);
const example = item("sample.md", 'response:\n{ "mode": "a" }\n{ "mode": "b" }');
const sources = new Map([note, type, example].map((entry) => [entry.id, entry]));
const problem: CodeProblem = {
  id: "p",
  criterionId: "c",
  attribution: "pre_existing",
  severity: "high",
  title: "描述不一致",
  condition: "按 mode: fast 或 mode: slow 读取时。",
  impact: "读取方可能忽略结果。",
  rationale:
    "设计说明的响应写作 mode: fast 或 mode: slow；公开类型和响应示例使用 mode: a 或 mode: b，二者不符。",
  evidenceIds: [...sources.keys()],
  locations: [...sources.values()].map(({ id, startLine, endLine }) => ({
    itemId: id,
    startLine,
    endLine,
  })),
};

test("the same finding gives the same author advice after a type rename or example rewrite", () => {
  const renamedType = new Map(sources).set(type.id, {
    ...type,
    text: type.text.replace("PacketReply", "PacketMessage"),
  });
  const rewrittenExample = new Map(sources).set(example.id, {
    ...example,
    text: "response:\n- mode: a\n- mode: b",
  });
  const places =
    "位置：guide.md:10–12（修改后）；wire.ts:10–16（修改后）；sample.md:10–12（修改后）";
  const action = "若设计说明仍是规范，请先和调用方确认兼容范围。";
  for (const rationale of [problem.rationale, `${problem.rationale}${action}`]) {
    const finding = { ...problem, rationale };
    const original = renderFinding(finding, sources, true);
    expect(original).toBe(
      [
        `改动前已存在：${problem.title}`,
        `${problem.condition} ${problem.impact}`,
        rationale,
        places,
      ].join("\n"),
    );
    expect(renderFinding(finding, renamedType, true)).toBe(original);
    expect(renderFinding(finding, rewrittenExample, true)).toBe(original);
  }
});

test("keeps the recorded conditional action instead of choosing a side", () => {
  const action = "需先确认调用方是否已切换协议，再决定以哪一侧为准。";
  const rationale = `${problem.condition}${problem.rationale}${action}`;
  const text = renderFinding({ ...problem, rationale }, sources, false);
  expect(text.split(problem.rationale)).toHaveLength(2);
  expect(text.split(action)).toHaveLength(2);
  expect(text.split("按 mode: fast 或 mode: slow 读取时")).toHaveLength(2);
  expect(text).not.toContain("写法对齐");
});

test("same-side context with identical path and range is identified by source ID", () => {
  const prior: CodeSourceItem = { ...note, id: "prior-context", role: "context" };
  const later = { ...prior, id: "later-context" };
  const collection = new Map([prior, later].map((s) => [s.id, s]));
  const text = renderFinding(
    {
      ...problem,
      evidenceIds: [prior.id, later.id, prior.id],
      locations: [{ itemId: later.id, startLine: later.startLine, endLine: later.endLine }],
    },
    collection,
    true,
  );
  for (const id of [prior.id, later.id]) expect(text.split(id)).toHaveLength(2);
});

test("a rationale citing an opinion alongside code is not presented as independently verified", () => {
  const opinion = { ...example, role: "opinion" as const };
  const text = renderFinding(problem, new Map(sources).set(opinion.id, opinion), true);
  expect(text).toContain("尚待独立核实");
  expect(text).toContain(problem.rationale);
  expect(text).not.toContain("写法对齐");
});

test("a cited place in the explanation does not hide a different file or a shorter line number", () => {
  const current: CodeSourceItem = {
    ...type,
    path: "reader.ts",
    side: "current",
    startLine: 1,
    endLine: 12,
  };
  const rationale = "参见 src/reader.ts:1 和 reader.ts:12。";
  const text = renderFinding(
    {
      ...problem,
      rationale,
      evidenceIds: [current.id],
      locations: [1, 12].map((line) => ({ itemId: current.id, startLine: line, endLine: line })),
    },
    new Map([[current.id, current]]),
    false,
  );
  expect(text).toContain(rationale);
  expect(text.split("位置：")[1]).toBe("reader.ts:1");
});

test("keeps conditional advice once when the linked summary also retells the scenario", () => {
  const advice = "若消费者仍读旧包，请保留兼容分支。";
  const finding = { ...problem, rationale: `${problem.rationale}${advice}` };
  const text = renderFinding(
    finding,
    sources,
    true,
    `标题的另一种写法\n${problem.condition}${problem.impact}\n${advice}\n验证方式：模拟中断窗口。`,
  );
  for (const once of [problem.condition, problem.impact, problem.rationale, advice])
    expect(text.split(once)).toHaveLength(2);
  expect(text).not.toMatch(/标题的另一种写法|模拟中断窗口/);
});
