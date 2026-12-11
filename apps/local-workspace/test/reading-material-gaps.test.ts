import { expect, test } from "bun:test";
import {
  type CodeEvaluationReport,
  type CodeSourceItem,
  type EvidenceItem,
  projectVisibleCodeSource,
} from "@lorelum/judge-protocol";
import {
  changeCoverage,
  concreteMaterialGaps,
  failedRequestScope,
} from "../src/reading-material-gaps.js";

function file(id: string, path: string, overrides: Partial<CodeSourceItem> = {}): CodeSourceItem {
  return {
    id,
    path,
    role: "target",
    side: "new",
    version: "head",
    contentIdentity: id,
    provenance: "github",
    complete: true,
    startLine: 1,
    endLine: 5,
    text: "a\nb\nc\nd\ne",
    ...overrides,
  };
}

function projected(id: string, state: "rendered" | "withheld" | "truncated"): EvidenceItem {
  return {
    schema: "lorelum.judge.evidence-item/v1",
    id,
    status: "present",
    render: {
      state,
      originalLength: 19,
      renderedLength: state === "rendered" ? 19 : state === "withheld" ? 0 : 9,
    },
  };
}

function report(items: CodeSourceItem[], entries: EvidenceItem[]): CodeEvaluationReport {
  return {
    schema: "lorelum.judge.code-evaluation-report/v1",
    id: "review",
    request: "审查",
    rendererVersion: "v1",
    sourceIdentity: "snapshot",
    status: "partial",
    issues: [],
    limitations: [],
    preparation: [],
    source: {
      schema: "lorelum.judge.source-snapshot/v1",
      items,
      issues: [],
      discovered: [],
      omitted: [],
      comparisons: [],
      consistent: true,
    },
    execution: {
      schema: "lorelum.judge.review-execution/v2",
      id: "execution",
      inputIdentity: "input",
      instrumentIdentity: "checker",
      definitionIdentity: "definition",
      planIdentity: "plan",
      sourceIdentity: "snapshot",
      instrument: {
        schema: "lorelum.judge.instrument-profile/v2",
        method: {
          kind: "program",
          checker: { id: "checker" },
          implementationVersion: "lorelum.judge.review-execution/v2",
          resultProtocolVersion: "lorelum.judge.review-result/v2",
          parserVersion: "lorelum.judge.review-parser/v2",
          runtime: { name: "test", version: "1" },
          repetitions: 1,
        },
      },
      plannedCount: 1,
      attempts: [
        {
          id: "first",
          index: 0,
          status: "partial",
          evidenceBundle: { schema: "lorelum.judge.evidence-bundle/v1", items: entries },
        },
      ],
    },
  };
}

test("withheld context stays missing on its revision until a usable attempt shows it", () => {
  const path = "src/worker.ts";
  const record = report(
    [
      file("new", path),
      file("context", path, { role: "context", version: "old-head" }),
      file("base", path, { side: "old", version: "base" }),
    ],
    [projected("new", "rendered"), projected("context", "withheld"), projected("base", "rendered")],
  );
  const second = {
    id: "second",
    index: 1,
    status: "failed" as const,
    evidenceBundle: {
      schema: "lorelum.judge.evidence-bundle/v1" as const,
      items: [projected("context", "rendered")],
    },
  };
  record.execution!.attempts.push(second);
  expect(concreteMaterialGaps(record)).toContain(
    "src/worker.ts（修改后，old-head）：第 1–5 行未完整展示",
  );
  expect(concreteMaterialGaps(record)).not.toContain("修改前");
  record.execution!.attempts[1]!.status = "completed";
  expect(concreteMaterialGaps(record)).toBe("");
});

test("non-contiguous selected lines and a supplemental response close only the matching interval", () => {
  const path = "src/cache.ts";
  const record = report([file("target", path)], [projected("target", "rendered")]);
  record.execution!.shownLines = { target: [5, 1, 3] };
  const gap = () => concreteMaterialGaps(record);
  expect(gap()).toContain("第 2、4 行未完整展示");
  record.evidenceRecovery = {
    pendingId: "consumer",
    formalInputIdentity: "input",
    planIdentity: "plan",
    sourceIdentity: "supplement",
    item: file("excerpt", path, { startLine: 2, endLine: 4, text: "b\nc\nd", complete: false }),
  };
  expect(gap()).toContain("第 2、4 行未完整展示");
  record.evidenceRecovery.requestIdentity = "supplemental-request";
  record.evidenceRecovery.responseIdentity = "supplemental-response";
  expect(gap()).toBe("");
  record.evidenceRecovery.item.version = "other";
  expect(gap()).toContain("src/cache.ts（修改后，head）：第 2、4 行未完整展示");
});

test("a truncated excerpt does not turn collected line numbers into the visible prefix or EOF", () => {
  const item = file("part", "src/consumer.ts", {
    role: "context",
    startLine: 41,
    endLine: 45,
    complete: false,
    text: "f\ng\nh\ni\nj",
  });
  const record = report([item], [projected("part", "truncated")]);
  const text = concreteMaterialGaps(record);
  expect(text).toContain("src/consumer.ts（修改后）：第 1–40 行未完整展示");
  expect(text).toContain("展示被截断，未记录完整行边界");
  expect(text).toContain("片段最远到第 45 行，文件末行未知");
  expect(text).not.toContain("46");
});

test("disjoint formal context excerpts together recover a withheld whole file", () => {
  const path = "src/consumer.ts";
  const record = report(
    [
      file("target", path),
      file("first", path, { role: "context", endLine: 2, text: "a\nb", complete: false }),
      file("last", path, { role: "context", startLine: 3, text: "c\nd\ne", complete: false }),
    ],
    [
      projected("target", "withheld"),
      projected("first", "rendered"),
      projected("last", "rendered"),
    ],
  );
  record.source.omitted.push(path);
  expect(concreteMaterialGaps(record)).toBe("");
  record.execution!.shownLines = { last: [4, 5] };
  expect(concreteMaterialGaps(record)).toContain("第 3 行未完整展示");
});

test("a missing projection record is not proof that every attempt withheld the file", () => {
  const record = report([file("context", "caller.ts")], [projected("context", "withheld")]);
  record.execution!.attempts.push({ id: "repeat", index: 1, status: "partial" });
  const text = concreteMaterialGaps(record);
  expect(text).toContain("caller.ts（修改后）：展示范围记录不全");
  expect(text).not.toContain("第 1–5 行未完整展示");
});

test("a path omitted during acquisition is not missing once every pinned comparison has both sides", () => {
  const path = "src/shared.ts";
  const items = [
    file("old", path, { side: "old", version: "merge-base" }),
    file("one", path, { version: "one" }),
    file("two", path, { version: "two" }),
  ];
  const record = report(
    items,
    items.map((s) => projected(s.id, "rendered")),
  );
  record.source.omitted = [path];
  record.source.comparisons = ["one", "two"].map((head) => ({
    source: head,
    kind: "git",
    base: "base",
    mergeBase: "merge-base",
    head,
    addedPaths: [],
    deletedPaths: [],
  }));
  expect(concreteMaterialGaps(record)).toBe("");
  record.execution!.shownLines = { two: [1, 2] };
  expect(concreteMaterialGaps(record)).toContain(
    "src/shared.ts（修改后，two）：第 3–5 行未完整展示",
  );
});

test("whole-PR coverage counts a modified path only when both fixed sides reach the formal input", () => {
  const items = [
    file("new", "modified.ts"),
    file("old", "modified.ts", { side: "old", version: "base" }),
    file("added", "added.ts"),
    file("removed", "removed.ts", { side: "old", version: "base" }),
    file("context", "unchanged.ts", { role: "context" }),
  ];
  const record = report(
    items,
    items.map((s) => projected(s.id, s.id === "old" ? "withheld" : "rendered")),
  );
  const pin = {
    kind: "pull:merge-base",
    source: "PR",
    base: "base",
    head: "head",
    mergeBase: "base",
    addedPaths: ["added.ts"],
    deletedPaths: ["removed.ts"],
  };
  record.source.comparisons = [pin];
  expect(changeCoverage(record)).toBeUndefined();
  record.source.comparisons = [{ ...pin, changedPathCount: 4 }];
  // Fourth changed path was never acquired; a complete head and a context file cannot fill it.
  expect(changeCoverage(record)).toEqual({ total: 4, acquired: 3, visible: 2 });
  record.execution!.attempts[0]!.evidenceBundle!.items[1] = projected("old", "rendered");
  expect(changeCoverage(record)).toEqual({ total: 4, acquired: 3, visible: 3 });
});

const llmMethod = () => ({
  kind: "llm" as const,
  provider: { protocol: "test", adapterVersion: "1" },
  endpointIdentity: "endpoint",
  model: { provider: "test", name: "test" },
  decoding: {},
  promptIdentity: "prompt",
  compilerVersion: "lorelum.judge.review-compiler/v2",
  renderVersion: "lorelum.judge.prompt-render/v2",
  parserVersion: "lorelum.judge.review-parser/v2",
  runtime: { name: "test", version: "1" },
  repetitions: 1,
});

function failedRequest() {
  const items = [
    file("before", "modified.ts", { side: "old", version: "base" }),
    file("after", "modified.ts"),
    file("added", "added.ts"),
  ];
  const record = report(
    items,
    items.map((item) => projected(item.id, "rendered")),
  );
  record.status = "failed";
  record.source.comparisons = [
    {
      kind: "pull:merge-base",
      source: "PR",
      base: "base",
      mergeBase: "base",
      head: "head",
      addedPaths: ["added.ts"],
      deletedPaths: [],
      changedPathCount: 2,
    },
  ];
  const execution = record.execution!;
  execution.instrument.method = llmMethod();
  const [attempt] = execution.attempts;
  attempt.status = "failed";
  attempt.failure = { category: "provider", code: "invalid_response", message: "invalid reply" };
  attempt.llm = {
    request: {
      model: "test",
      modelProvider: "test",
      endpointIdentity: "endpoint",
      parameters: {},
      promptIdentity: "prompt",
      messagesIdentity: "render",
      renderIdentity: "render",
    },
    unknowns: ["response_metadata_missing"],
  };
  return record;
}

test("a failed model call records host input without gaining assessed coverage", () => {
  const record = failedRequest();
  expect(failedRequestScope(record)).toEqual({
    coverage: { total: 2, acquired: 2, visible: 2 },
    materialGaps: "",
  });
  expect(concreteMaterialGaps(record)).toBe("");
  expect(changeCoverage(record)).toEqual({ total: 2, acquired: 2, visible: 0 });
});

test("an empty changed file counts only when its empty projection was included", () => {
  const record = failedRequest();
  record.source.items[2] = file("added", "added.ts", { text: "", endLine: 0 });
  const render = record.execution!.attempts[0].evidenceBundle!.items[2]!.render!;
  render.originalLength = render.renderedLength = 0;
  expect(failedRequestScope(record)?.coverage?.visible).toBe(2);
  render.state = "withheld";
  expect(failedRequestScope(record)?.coverage?.visible).toBe(1);
});

test("failed request diagnostics retain missing sides, selected-line limits and acquisition gaps", () => {
  const record = failedRequest();
  const pin = record.source.comparisons[0]!;
  pin.changedPathCount = 3;
  pin.addedPaths!.push("missing.ts");
  record.source.omitted = ["missing.ts"];
  record.execution!.shownLines = { before: [1, 2] };
  const scope = failedRequestScope(record)!;
  expect(scope.coverage).toEqual({ total: 3, acquired: 2, visible: 1 });
  expect(scope.materialGaps).toContain("modified.ts（修改前）：第 3–5 行未完整展示");
  expect(scope.materialGaps).toContain("未取得 missing.ts（修改后）");
  expect(scope.materialGaps).not.toContain("无展示范围记录");
});

test("a prepared bundle cannot establish that a matching request was made", () => {
  const record = failedRequest();
  const [attempt] = record.execution!.attempts;
  attempt.failure!.code = "unsupported_config";
  expect(failedRequestScope(record)).toBeUndefined();
  attempt.failure!.code = "invalid_response";
  attempt.llm!.request.messagesIdentity = "different";
  expect(failedRequestScope(record)).toBeUndefined();
  delete attempt.llm;
  expect(failedRequestScope(record)).toBeUndefined();
  expect(concreteMaterialGaps(record)).toContain("无展示范围记录");
});

test("a failed repeat's rendered sides cannot fill the usable repeat's withheld evidence", () => {
  const record = failedRequest();
  const execution = record.execution!;
  execution.plannedCount = 2;
  execution.attempts.push({
    id: "second",
    index: 1,
    status: "partial",
    evidenceBundle: {
      schema: "lorelum.judge.evidence-bundle/v1",
      items: [
        projected("before", "withheld"),
        projected("after", "rendered"),
        projected("added", "rendered"),
      ],
    },
  });
  expect(failedRequestScope(record)).toBeUndefined();
  expect(changeCoverage(record)).toEqual({ total: 2, acquired: 2, visible: 1 });
  expect(concreteMaterialGaps(record)).toContain("modified.ts（修改前）：第 1–5 行未完整展示");
});

test("the host replays the instrument's actual prefix and intersects it with selected lines", () => {
  const entry = projected("consumer", "truncated");
  const render = entry.render!;
  // In plain mode 16 characters include both numbered lines 1 and 2. Escaping
  // <evidence in the formal LLM prompt leaves room for only the first line.
  render.originalLength = 24;
  render.renderedLength = 16;
  const record = report(
    [file("consumer", "reader.ts", { text: "<evidence>\nx\ny\nz", endLine: 4 })],
    [entry],
  );
  const exec = record.execution!;
  const read = () => concreteMaterialGaps(record, projectVisibleCodeSource);
  expect(read()).toContain("第 3–4 行未完整展示");
  exec.shownLines = { consumer: [2, 3, 4] };
  expect(read()).toContain("第 1、3–4 行未完整展示");
  delete exec.shownLines;

  exec.instrument.method = llmMethod();
  // The same text has a different original length in escaped mode. A stale
  // length, unknown renderer or unbound snapshot cannot establish a boundary.
  expect(read()).toContain("未记录完整行边界");
  render.originalLength = 27;
  expect(read()).toContain("第 2–4 行未完整展示");
  exec.sourceIdentity = "other";
  expect(read()).toContain("未记录完整行边界");
  exec.sourceIdentity = record.sourceIdentity;
  exec.instrument.method.renderVersion = "unknown";
  expect(read()).toContain("未记录完整行边界");
});
