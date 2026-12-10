import { expect, test } from "bun:test";
import type { CodeProblem, CodeSourceItem, PendingObservation } from "@lorelum/judge-protocol";
import { authorAction } from "../src/reading-author-actions.js";

const sources = new Map<string, CodeSourceItem>();
for (const path of ["wire.ts", "wire.test.ts", "protocol.md"]) {
  sources.set(path, {
    id: path,
    path,
    role: "target",
    side: "current",
    version: "a",
    contentIdentity: path,
    text: "",
    startLine: 1,
    endLine: 1,
    complete: true,
    provenance: "provided",
  });
}
const mismatch: CodeProblem = {
  id: "frame",
  criterionId: "wire",
  severity: "low",
  attribution: "undetermined",
  title: "空 checksum 帧没有回退到 legacyDigest",
  condition: "checksum 缺失且 legacyDigest 非空。",
  impact: "按协议构造的帧不能解析。",
  rationale: "规范要求回退；当前实现和测试都只接受显式 checksum。",
  evidenceIds: [...sources.keys()],
  locations: [{ itemId: "wire.ts", startLine: 1, endLine: 1 }],
};
const pending: PendingObservation = {
  id: "choice",
  criterionId: "wire",
  kind: "author",
  evidenceIds: [...sources.keys()].reverse(),
  question: "缺少 checksum 时，应按规范接受 legacyDigest，还是拒绝帧？",
  reason: "这决定是修 parseFrame 还是改契约与测试。",
};
const scope: PendingObservation = {
  ...pending,
  question: "拆出缓冲区分配器，是在本 PR 完成还是另开 change？",
  reason: "这是一项结构性维护，本 PR 未显示它导致正确性问题。",
};

test("ties the compact two-way instruction to one finding, without retelling its evidence", () => {
  const unrelated = {
    ...mismatch,
    id: "order",
    title: "保留重复字段时顺序错误",
    condition: "时间戳相同。",
  };
  const result = authorAction(pending, [unrelated, mismatch], sources);
  expect(result?.kind === "contract" && result.problemId).toBe("frame");
  expect(result?.action).toContain("实现和测试");
  expect(result?.action).toContain("更新契约");
  expect(result?.action).not.toContain(pending.reason);
  expect(result?.action).not.toContain(mismatch.impact);
  expect(authorAction(pending, [unrelated], sources)).toBeUndefined();
});

test("leaves the decision open when the evidence, criterion or subject does not identify one finding", () => {
  const cases: [PendingObservation, CodeProblem[]][] = [
    [pending, [mismatch, { ...mismatch, id: "other-frame" }]],
    [{ ...pending, criterionId: "performance" }, [mismatch]],
    [{ ...pending, evidenceIds: ["wire.ts"] }, [{ ...mismatch, evidenceIds: ["wire.ts"] }]],
    [{ ...pending, evidenceIds: ["wire.ts", "protocol.md"] }, [mismatch]],
    [{ ...pending, question: "wire.ts 应改实现还是改规范以调整超时上限？" }, [mismatch]],
    [{ ...pending, kind: "evidence" }, [mismatch]],
    [{ ...pending, read: { path: "wire.ts", side: "old", startLine: 1, endLine: 2 } }, [mismatch]],
    [
      { ...pending, reason: "这决定是修 parseFrame 还是改契约；取决于旧客户端是否仍在使用。" },
      [mismatch],
    ],
  ];
  for (const [q, problems] of cases) expect(authorAction(q, problems, sources)).toBeUndefined();
});

test("a question about scope alone is not a choice between the contract and observed behavior", () => {
  const q = {
    ...pending,
    question: "checksum 和 legacyDigest 的实现要在本次 PR 里修还是另开 PR？",
    reason: "规范和回归测试均要求兼容旧数据。",
  };
  expect(authorAction(q, [mismatch], sources)).toBeUndefined();
});

test("retains mixed references and missing citations in the untransformed author record", () => {
  for (const role of ["opinion", "requirement", undefined] as const) {
    const material = new Map(sources);
    if (role) material.set("protocol.md", { ...sources.get("protocol.md")!, role });
    else material.delete("protocol.md");
    expect(authorAction(pending, [mismatch], material)).toBeUndefined();
    expect(authorAction(scope, [], material)).toBeUndefined();
  }
});

test("recommends a separate PR for an expressly non-correctness refactor, not a required change", () => {
  const result = authorAction(scope, [], sources);
  expect(result?.kind).toBe("scope");
  expect(result?.action).toContain("缓冲区分配器");
  expect(result?.action).toContain("建议另开 PR");
  expect(result?.action).toContain("未显示");
  for (const q of [
    { ...scope, reason: "这是结构性维护。" },
    { ...scope, reason: "若重构不影响正确性，可以稍后处理。" },
    { ...scope, reason: "重构不影响正确性，但必须在发布前完成。" },
    { ...scope, reason: "无法证明这个结构性重构不影响正确性。" },
    { ...scope, reason: "重构不影响正确性，但旧部署是否依赖它？" },
    { ...scope, question: "缓冲区迁移在本 PR 合并还是另开 PR？" },
    { ...scope, question: "重构要拆成几个函数？" },
  ])
    expect(authorAction(q, [], sources)).toBeUndefined();
});

test("an explicit prerequisite blocks deferring that refactor, not a different change in the same file", () => {
  const fix = {
    ...mismatch,
    criterionId: "lifetime",
    rationale: "修复对象重复释放依赖于拆出缓冲区分配器。",
  };
  expect(authorAction(scope, [fix], sources)).toBeUndefined();
  expect(
    authorAction(scope, [{ ...fix, rationale: "修复对象重复释放依赖于拆出句柄计数器。" }], sources)
      ?.kind,
  ).toBe("scope");
});
