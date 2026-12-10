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

test("uses cited values and keeps historical guidance conditional", () => {
  const text = renderFinding(problem, sources, true);
  expect(text).toContain(
    "按公开类型和响应示例，建议将 guide.md:10–12（修改后） 的 mode 写法对齐为 a / b",
  );
  expect(text.split("guide.md")).toHaveLength(2);
  expect(text).toContain("改动前已存在");
  expect(text).toContain("可能忽略结果");
  expect(text).not.toContain("阻塞");
});

test("uncited declarations and conflicting examples do not establish direction", () => {
  const clipped = {
    ...problem,
    locations: problem.locations.map((l) => (l.itemId === type.id ? { ...l, startLine: 11 } : l)),
  };
  expect(renderFinding(clipped, sources, true)).not.toContain("写法对齐");
  const changed = new Map(sources).set(example.id, { ...example, text: '{ "mode": "c" }' });
  expect(renderFinding(problem, changed, true)).not.toContain("写法对齐");
});

test("additional evidence and duplicate locations do not decide which description to align", () => {
  const extra = item("cache.rs", "const SIZE: usize = 4;");
  const collection = new Map(sources).set(extra.id, extra);
  const extended = {
    ...problem,
    condition: "消费者按说明读取时。",
    evidenceIds: [...collection.keys()],
    locations: [
      ...problem.locations,
      ...problem.locations,
      { itemId: extra.id, startLine: 10, endLine: 10 },
    ],
  };
  expect(renderFinding(extended, collection, false)).toContain("写法对齐");
  collection.set(extra.id, { ...extra, text: 'let mode = "legacy";' });
  expect(renderFinding(extended, collection, false)).not.toContain("写法对齐");
});

test("requires a recorded conflict about the same response, not unrelated uses of the field", () => {
  const request = new Map(sources).set(type.id, {
    ...type,
    text: type.text.replace("PacketReply", "PacketRequest"),
  });
  expect(renderFinding(problem, request, false)).not.toContain("写法对齐");
  const requestExample = new Map(sources).set(example.id, {
    ...example,
    text: example.text.replace("response:", "request:"),
  });
  expect(renderFinding(problem, requestExample, false)).not.toContain("写法对齐");
  const unrelated = { ...problem, rationale: "公开类型和示例的 mode 一致；调用方的请求编号不符。" };
  expect(renderFinding(unrelated, sources, false)).not.toContain("写法对齐");
  const distinct = {
    ...problem,
    rationale: `${problem.rationale} 此处分别描述 OtherReply 和 PacketReply。`,
  };
  expect(renderFinding(distinct, sources, true)).not.toContain("写法对齐");
});

test("uses original line numbers for CR-only excerpts without reading adjacent text", () => {
  const cr = new Map(sources);
  cr.set(note.id, {
    ...note,
    text: `request:\r${note.text.replaceAll("\n", "\r")}\rmode: unrelated`,
    startLine: 9,
    endLine: 13,
  });
  expect(renderFinding(problem, cr, false)).toContain("建议将 guide.md:10–12");
  const clipped = {
    ...problem,
    locations: problem.locations.map((l) => (l.itemId === note.id ? { ...l, endLine: 11 } : l)),
  };
  expect(renderFinding(clipped, cr, false)).not.toContain("写法对齐");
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
