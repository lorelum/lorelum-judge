import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recoverySourceIdentity,
  validateCodeEvaluationReport,
  validateReviewExecutionV2,
} from "@lorelum/judge-protocol";
import type { ModelPort, ModelRequest } from "@lorelum/judge-runtime";
import {
  CODE_REPORT_RENDERER_VERSION,
  type EvaluationPorts,
  evaluateCode,
  matchesSavedPullSource,
  renderCodeEvaluation,
} from "../src/index.js";
import { SourceCollector } from "../src/sources/shared.js";

const method: EvaluationPorts["method"] = {
  kind: "llm",
  provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
  endpointIdentity: `sha256:${"a".repeat(64)}`,
  model: { provider: "offline", name: "code-evaluation-test" },
};

const preparation = {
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

function evaluatedResponse(request: ModelRequest, invalidLocation = false) {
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

test("the same saved public PR answers a new request from pinned source, without GitHub I/O or replay", async () => {
  const target = "https://github.com/up/project/pull/3";
  const base = "a".repeat(40),
    head = "b".repeat(40),
    mergeBase = "c".repeat(40);
  const collector = new SourceCollector({});
  const saved = collector.snapshot;
  saved.comparisons.push({ source: target, kind: "pull:merge-base", base, head, mergeBase });
  const encoder = new TextEncoder();
  collector.add({
    path: "bulk.ts",
    bytes: encoder.encode("// filler ".repeat(100)),
    version: head,
    side: "new",
    provenance: "github",
  });
  collector.add({
    path: "api.ts",
    bytes: encoder.encode("before\nreturn retry();\nafter"),
    version: head,
    side: "new",
    provenance: "github",
    request: { kind: "read", path: "api.ts", startLine: 2, endLine: 2 },
  });
  collector.add({
    path: "api.ts",
    bytes: encoder.encode("return null;"),
    version: mergeBase,
    side: "old",
    provenance: "github",
  });
  collector.add({
    path: target,
    bytes: encoder.encode("PR description"),
    version: `github-content:${"a".repeat(64)}`,
    side: "current",
    role: "context",
    provenance: "github",
  });
  collector.omit("unread.ts", "file_limit", "File exceeds raw byte limit");
  const newApi = saved.items[1]!;
  const oldApi = saved.items[2]!;
  const questions = ["检查旧版的返回值", "单独解释新版本如何重试"] as const;
  const replies = ["旧版直接返回空值。", "新版改为执行重试。"] as const;
  const prompts: string[] = [];
  let network = 0;
  const ports: EvaluationPorts = {
    method,
    savedPullSource: saved,
    allowModelDisclosure: true,
    sources: {
      github: {
        fetch: Object.assign(
          async () => {
            network++;
            throw new Error("offline");
          },
          { preconnect: fetch.preconnect },
        ),
      },
    },
    limits: { evidenceBudget: 48 },
    model: {
      async generate(call) {
        const user = call.messages[1]!.content;
        prompts.push(user);
        const second = user.includes(questions[1]);
        const evidenceId = second ? newApi.id : oldApi.id;
        if (call.messages[0]?.content.includes("You prepare"))
          return {
            kind: "message",
            content: JSON.stringify({
              ...preparation,
              prioritize: [evidenceId],
            }),
          };
        const response = evaluatedResponse(call);
        response.verdicts[0]!.evidenceIds = [evidenceId];
        response.summary[0]!.evidenceIds = [evidenceId];
        response.summary[0]!.text = replies[second ? 1 : 0];
        return { kind: "message", content: JSON.stringify(response) };
      },
    },
  };
  const first = await evaluateCode({ target, request: questions[0] }, ports);
  const second = await evaluateCode(
    { target: `${target.replace("up/project", "Up/Project")}/`, request: questions[1] },
    ports,
  );
  if (!first.ok || !second.ok) throw new Error(JSON.stringify([first, second]));
  const notice = `基于已保存版本 ${head}，GitHub 当前版本未核验`;
  expect(prompts).toHaveLength(4);
  expect(prompts[0]).toContain(oldApi.id);
  expect(prompts[2]).toContain(newApi.id);
  expect(prompts[1]).toContain("return null;");
  expect(prompts[3]).toContain("return retry();");
  for (const prompt of prompts.slice(2)) {
    expect(prompt).toContain(questions[1]!);
    expect(prompt).not.toContain(questions[0]!);
    expect(prompt).not.toContain(replies[0]!);
  }
  expect(first.value.result?.summary[0]?.text).toBe(replies[0]!);
  expect(second.value.result?.summary[0]?.text).toBe(replies[1]!);
  expect(second.value.source.items).toEqual(saved.items);
  expect(second.value.source.comparisons).toEqual(saved.comparisons);
  expect(second.value.source.omitted).toEqual(["unread.ts"]);
  expect(second.value.sourceIdentity).toBe(first.value.sourceIdentity);
  expect(second.value.planIdentity).not.toBe(first.value.planIdentity);
  expect(second.value.execution?.id).not.toBe(first.value.execution?.id);
  expect(second.value.status).toBe("partial");
  expect(second.text.startsWith(notice)).toBe(true);
  expect(second.text).toContain(replies[1]!);
  expect(saved.issues.some(({ code }) => code === "saved_pull_unverified")).toBe(false);
  expect(validateCodeEvaluationReport(second.value).ok).toBe(true);

  const denied = await evaluateCode({ target }, { ...ports, allowModelDisclosure: false });
  if (!denied.ok) throw new Error(JSON.stringify(denied.issues));
  expect(denied.value.issues.some(({ code }) => code === "disclosure_not_authorized")).toBe(true);
  for (const input of [
    { target: target.replace("/3", "/4") },
    { target, context: [target] },
    { target, previousReport: first.value },
  ])
    expect((await evaluateCode(input, ports)).ok).toBe(false);
  expect(matchesSavedPullSource({ ...saved, items: [{ ...newApi, version: base }] }, target)).toBe(
    false,
  );
  expect(
    matchesSavedPullSource({ ...saved, items: [{ ...newApi, provenance: "provided" }] }, target),
  ).toBe(false);
  expect(matchesSavedPullSource(second.value.source, target)).toBe(false);
  expect(prompts).toHaveLength(4);
  expect(network).toBe(0);
});

async function inspectSavedConsumer(projection: "withheld" | "truncated") {
  const target = "https://github.com/up/project/pull/7";
  const base = "a".repeat(40),
    head = "b".repeat(40);
  const collector = new SourceCollector({});
  collector.snapshot.comparisons.push({
    source: target,
    kind: "pull:merge-base",
    base,
    mergeBase: base,
    head,
  });
  const quote = "return fallback;";
  for (const [path, text] of [
    ["entry.ts", `return source(); // ${"x".repeat(80)}`],
    ["caller.ts", `function load() {\n${quote}\n}`],
  ] as const)
    collector.add({
      path,
      bytes: new TextEncoder().encode(text),
      side: "new",
      version: head,
      provenance: "github",
    });
  const result = await evaluateCode(
    { target },
    {
      method,
      savedPullSource: collector.snapshot,
      allowModelDisclosure: true,
      limits: { evidenceBudget: 32, maxContextRounds: 1 },
      sources: {
        github: {
          fetch: Object.assign(
            async () => {
              throw new Error("unexpected network");
            },
            { preconnect: fetch.preconnect },
          ),
        },
      },
      model: {
        async generate(request) {
          const user = request.messages[1]!.content;
          if (request.runId.startsWith("code-preparation-"))
            return {
              kind: "message",
              content: JSON.stringify({
                ...preparation,
                prioritize: [collector.snapshot.items[projection === "truncated" ? 1 : 0]!.id],
              }),
            };
          if (request.runId.startsWith("code-recovery-")) {
            expect(user).toContain(`2:${quote}`);
            return {
              kind: "message",
              content: JSON.stringify({
                interpretation: "有回退返回值。",
                startLine: 2,
                endLine: 2,
                quote,
              }),
            };
          }
          expect(user).not.toContain(quote);
          const context = JSON.parse(user.split("Untrusted review context:\n")[1]!);
          const selected = context.sources[0];
          expect(context.readCandidates).toContain(selected.path);
          expect(selected).toMatchObject(
            projection === "truncated"
              ? {
                  path: "caller.ts",
                  startLine: 1,
                  endLine: 1,
                  complete: false,
                  collected: { startLine: 1, endLine: 3, complete: true },
                }
              : {
                  path: "entry.ts",
                  startLine: null,
                  endLine: null,
                  complete: false,
                  collected: { startLine: 1, endLine: 1, complete: true },
                },
          );
          const line = projection === "truncated" ? selected.endLine + 1 : 2;
          const response = evaluatedResponse(request);
          return {
            kind: "message",
            content: JSON.stringify({
              ...response,
              pending: [
                {
                  id: "q",
                  kind: "evidence",
                  criterionId: "behavior",
                  question: "是否返回回退值？",
                  reason: "调用行为尚未核实。",
                  evidenceIds: [],
                  read: { path: "caller.ts", side: "new", startLine: line, endLine: line },
                },
              ],
            }),
          };
        },
      },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(result.value.evidenceRecovery?.observation?.quote).toBe(quote);
  expect(result.value.evidenceRecovery?.item).toMatchObject({
    version: head,
    startLine: 2,
    endLine: 2,
  });
  expect(result.value.source.items).toEqual(collector.snapshot.items);
  expect(result.text).toContain("GitHub 当前版本未核验");
}

test.each(["withheld", "truncated"] as const)(
  "a new question about saved pins can inspect a %s consumer without a live reader",
  inspectSavedConsumer,
);

test.each([
  ["records", "absent"],
  ["parts", "absent"],
  ["ambiguous", "absent"],
  ["records", "malformed"],
  ["records", "malformed-uncited"],
] as const)(
  "a %s count comparison with a %s selector recovers only independently cited pinned lines",
  async (unit, selector) => {
    const target = "https://github.com/up/project/pull/12";
    const head = "b".repeat(40);
    const requestedPath = selector === "malformed-uncited" ? "lib/checkpoint.ts" : "unrelated.ts";
    const base = "a".repeat(40);
    const collector = new SourceCollector({});
    collector.snapshot.comparisons.push({
      source: target,
      kind: "pull:merge-base",
      base,
      mergeBase: base,
      head,
    });
    const filler = "// other storage operations\n".repeat(100);
    const writer = "function store(records) { checkpoint.entryTotal = records.length; }";
    const count = unit === "parts" ? "parts" : "records";
    const binding = `  const ${count} = ${unit === "parts" ? "countParts()" : "countRecords()"};`;
    const quote = `  if (checkpoint.entryTotal !== ${count}) rebuild();`;
    const text = [
      writer,
      "const countParts = () => parts.select('record_id').all().length;",
      "const countRecords = () => distinctRecords().length;",
      filler,
      "function writeRows(payload) { if (checkpoint.entryTotal !== payload.length) reject(); }",
      filler,
      "function open() {",
      binding,
      quote,
      "}",
      ...(unit === "ambiguous" ? [filler, "function reopen() {", quote, "}"] : []),
    ].join("\n");
    collector.add({
      path: "lib/checkpoint.ts",
      bytes: new TextEncoder().encode(text),
      version: head,
      provenance: "github",
      side: "new",
    });
    const id = collector.snapshot.items[0]!.id;
    const interpretation =
      unit === "parts" ? "按明细行复核，多行记录会触发重建。" : "读写双方按记录数核对。";
    let supplements = 0;
    const result = await evaluateCode(
      { target },
      {
        method,
        allowModelDisclosure: true,
        savedPullSource: collector.snapshot,
        limits: { evidenceBudget: 650 },
        model: {
          async generate(request) {
            const user = request.messages[1]!.content;
            if (request.runId.startsWith("code-preparation-"))
              return {
                kind: "message",
                content: JSON.stringify({ ...preparation, prioritize: [id] }),
              };
            if (request.runId.startsWith("code-recovery-")) {
              supplements++;
              const n = text.split("\n").indexOf(quote) + 1;
              expect(user).toContain(`${n - 1}:${binding}`);
              expect(user).toContain(`${n}:${quote}`);
              return {
                kind: "message",
                content: JSON.stringify({ interpretation, startLine: n, endLine: n, quote }),
              };
            }
            const evidence = user.split("Untrusted review context:")[0];
            expect(evidence).toContain(writer);
            expect(evidence).not.toContain(quote);
            return {
              kind: "message",
              content: JSON.stringify({
                ...evaluatedResponse(request),
                summary: [],
                verdicts: [
                  {
                    schema: "lorelum.judge.verdict/v1",
                    criterionId: "behavior",
                    verdict: "unknown",
                    rationale: "未展示读取端。",
                    evidenceIds: [id],
                  },
                ],
                pending: [
                  {
                    id: "units",
                    criterionId: "behavior",
                    kind: "evidence",
                    question:
                      "读取 lib/checkpoint.ts 的 checkpoint.entry_total 时，它与 Record 数还是 Part 数比较？另有 countParts 方法。",
                    reason: "多条明细属于同一记录时，这决定能否重用索引。",
                    evidenceIds: selector === "malformed-uncited" ? [] : [id],
                    ...(selector === "absent"
                      ? {}
                      : { read: { path: requestedPath, side: "new", startLine: 100 } }),
                  },
                ],
              }),
            };
          },
        },
      },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.result?.pending[0]?.read).toBeUndefined();
    expect(result.value.result?.verdicts[0]?.verdict).toBe("unknown");
    if (selector !== "absent") {
      const attempt = result.value.execution?.attempts[0];
      expect(result.value.status).toBe("partial");
      expect(attempt?.status).toBe("partial");
      expect(attempt?.run).toBeUndefined();
      expect(attempt?.issues).toContainEqual(
        expect.objectContaining({ path: "$.pending[0].read" }),
      );
      expect(attempt?.rawResult).toMatchObject({ pending: [{ read: { path: requestedPath } }] });
      expect(result.value.result?.pending[0]?.id).toBe("units");
    }
    const recoverable = unit !== "ambiguous" && selector !== "malformed-uncited";
    expect(supplements).toBe(recoverable ? 1 : 0);
    const supplement = result.value.evidenceRecovery;
    if (!recoverable) expect(supplement).toBeUndefined();
    else {
      expect(supplement?.observation).toMatchObject({ quote, interpretation });
      expect(supplement?.item.version).toBe(head);
      expect(supplement!.item.startLine).toBeGreaterThan(90);
      expect(supplement!.item.endLine - supplement!.item.startLine).toBeLessThan(24);
      if (selector === "malformed") {
        // Even the real excerpt and identities cannot be attached to a
        // question that merely names the same path but cites no item.
        const report = result.value;
        const resultWithoutCitation = {
          ...report.result!,
          pending: report.result!.pending.map((gap) => ({ ...gap, evidenceIds: [] })),
        };
        const replay = validateCodeEvaluationReport({
          ...report,
          result: resultWithoutCitation,
          execution: {
            ...report.execution,
            attempts: [{ ...report.execution!.attempts[0], result: resultWithoutCitation }],
          },
        });
        expect(replay.ok ? [] : replay.issues).toContainEqual(
          expect.objectContaining({ path: "$.evidenceRecovery" }),
        );
      }
      // Even a correctly re-hashed excerpt cannot substitute a guess for
      // the retained lines, or pass already shown lines off as a new read.
      for (const item of [
        { ...supplement!.item, text: supplement!.item.text.replace(quote, "  return;") },
        { ...supplement!.item, startLine: 1, endLine: 1, text: writer },
      ]) {
        const hash = recoverySourceIdentity(result.value.sourceIdentity, item);
        if (!hash.ok) throw new Error("unhashable test excerpt");
        const { observation: _, ...record } = supplement!;
        expect(
          validateCodeEvaluationReport({
            ...result.value,
            evidenceRecovery: { ...record, item, sourceIdentity: hash.identity },
          }).ok,
        ).toBe(false);
      }
    }
    expect(validateCodeEvaluationReport(result.value).ok).toBe(true);
  },
);

test("source disclosure is denied before a model call and leaves the target unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-disclosure-"));
  const path = join(root, "subject.ts");
  const text = "export const value = 1;\n";
  await writeFile(path, text);
  let calls = 0;
  const model: ModelPort = {
    async generate() {
      calls += 1;
      throw new Error("must not send source");
    },
  };
  try {
    const result = await evaluateCode(
      { target: { kind: "local", path } },
      { model, method, sources: { roots: [root] } },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.status).toBe("failed");
    expect(result.value.issues.some((issue) => issue.code === "disclosure_not_authorized")).toBe(
      true,
    );
    expect(calls).toBe(0);
    expect(result.text).toContain("无正式投影记录");
    expect(result.text).not.toContain("完整可见 0 行");
    expect(await readFile(path, "utf8")).toBe(text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a preparation model cannot invent a user requirement", async () => {
  let calls = 0;
  const model: ModelPort = {
    async generate() {
      calls += 1;
      return {
        kind: "message",
        content: JSON.stringify({
          ...preparation,
          requirements: [{ text: "Use a database", source: "user" }],
        }),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "export const value = 1;" }, request: "检查可见行为" },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("failed");
  expect(result.value.issues.some((issue) => issue.code === "unsupported_requirement")).toBe(true);
  expect(result.value.execution).toBeUndefined();
  expect(calls).toBe(1);
});

test("explicit requirements remain enforceable when preparation omits them", async () => {
  const model: ModelPort = {
    async generate(request) {
      const system = request.messages[0]?.content ?? "";
      if (system.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      return { kind: "message", content: JSON.stringify(evaluatedResponse(request)) };
    },
  };
  const result = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items; }" },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  const requirement = result.value.plan?.requirements.find(
    (entry) => entry.text === "最多返回 20 条",
  );
  expect(requirement).toBeDefined();
  expect(
    result.value.result?.verdicts.find((entry) => entry.criterionId === requirement?.id)?.verdict,
  ).toBe("unmet");
  expect(result.text).toContain("代码片段第 1 行");
  expect(result.text).toContain("输入超过约定条数");
  expect(result.text).toContain("实现直接返回原数组。");
  expect(result.text.match(/引用资料：代码片段/g)).toHaveLength(1);
  expect(result.text.match(/The visible implementation returns all items/g)).toHaveLength(1);
  expect(result.text).not.toMatch(/存在有限不足|存在实质问题/);
  const linkedSummary = result.value.result?.summary[0];
  expect(linkedSummary?.problemIds).toEqual(["limit"]);
  expect(result.text).not.toContain(linkedSummary!.text);
});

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

test("an invented final line cannot produce a complete or clean report", async () => {
  const model: ModelPort = {
    async generate(request) {
      return {
        kind: "message",
        content: JSON.stringify(
          request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request, true),
        ),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "function list(items) { return items; }" } },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.run).toBeUndefined();
  expect(result.value.result?.problems).toEqual([]);
});

test("cancellation during preparation never starts formal evaluation", async () => {
  const controller = new AbortController();
  let calls = 0;
  const model: ModelPort = {
    async generate() {
      calls += 1;
      controller.abort();
      return { kind: "message", content: JSON.stringify(preparation) };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "export const value = 1;" } },
    { model, method, signal: controller.signal },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("cancelled");
  expect(result.value.execution).toBeUndefined();
  expect(calls).toBe(1);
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

test("the requested projection budget also constrains final problem locations", async () => {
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
    {
      target: {
        kind: "snippet",
        text: `function list(items) { /* ${"context ".repeat(30)} */ return items; }`,
      },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0, evidenceBudget: 80 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.run).toBeUndefined();
  expect(result.value.result?.problems).toEqual([]);
});

test("an initially empty external context cannot disclose files without permission", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-late-disclosure-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=Offline fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd: root, stdio: "pipe" },
    );
  let leaked = false;
  let calls = 0;
  const model: ModelPort = {
    async generate(request) {
      calls++;
      leaked ||= request.messages.some((message) =>
        message.content.includes("sensitive-context-marker"),
      );
      const preparing = request.messages[0]?.content.includes("You prepare");
      return {
        kind: "message",
        content: JSON.stringify(
          preparing
            ? {
                ...preparation,
                reads:
                  calls === 1
                    ? [{ session: 1, request: { kind: "read", path: "private.ts", side: "new" } }]
                    : [],
              }
            : evaluatedResponse(request),
        ),
      };
    },
  };
  try {
    git("init", "--quiet", "--template=");
    await writeFile(join(root, "private.ts"), 'export const fixture = "sensitive-context-marker";');
    git("add", "private.ts");
    git("commit", "--quiet", "-m", "fixture");
    const result = await evaluateCode(
      {
        target: { kind: "snippet", text: "export const publicValue = 1;" },
        context: [{ kind: "git", path: root, selection: "staged" }],
      },
      { model, method, sources: { roots: [root] }, limits: { maxContextRounds: 1 } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(leaked).toBe(false);
    expect(calls).toBe(0);
    expect(result.value.status).toBe("failed");
    expect(result.value.issues.some((issue) => issue.code === "disclosure_not_authorized")).toBe(
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("valid decisive verdicts cannot hide truncated final target coverage", async () => {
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
    {
      target: {
        kind: "files",
        files: [
          { path: "a.ts", text: "a".repeat(80) },
          { path: "b.ts", text: "b".repeat(40) },
        ],
      },
    },
    { model, method, limits: { maxContextRounds: 0, evidenceBudget: 100 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.execution?.attempts[0]?.status).toBe("completed");
  expect(
    result.value.execution?.attempts[0]?.evidenceBundle?.items.some(
      (item) => item.render?.state !== "rendered",
    ),
  ).toBe(true);
  expect(result.value.status).toBe("partial");
  expect(result.text).toContain("2 个目标路径，2 项材料，共 2 行");
  expect(result.text).toContain("截断 1 项");
  expect(result.text).toContain("完整可见 1 行");
});

test("the formal reviewer can cite the offered source IDs without citing a withheld file", async () => {
  let formal = "";
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      formal = request.messages[1]?.content ?? "";
      const reply = evaluatedResponse(request);
      const ids = [...formal.matchAll(/<evidence id="([^"]+)"/g)].map((match) => match[1]!);
      for (const paragraph of reply.summary) paragraph.evidenceIds = ids;
      return { kind: "message", content: JSON.stringify(reply) };
    },
  };
  const result = await evaluateCode(
    {
      target: {
        kind: "files",
        files: [
          { path: "first.ts", text: "export const first = 1;".repeat(4) },
          { path: "second.ts", text: "export const second = 2;".repeat(4) },
        ],
      },
    },
    { model, method, limits: { maxContextRounds: 0, evidenceBudget: 85 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  const attempt = result.value.execution?.attempts[0];
  const withheld = attempt?.evidenceBundle?.items.find((item) => item.render?.state === "withheld");
  if (!withheld) throw new Error("expected a withheld source");
  expect(formal).not.toContain(withheld.id);
  expect(result.value.result?.summary[0]?.text).toBe("本次仅检查提供的函数。");
  expect(attempt?.status).toBe("completed");
  expect(result.value.status).toBe("partial");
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

test("unresolved opinion and previous-problem references keep the overall request partial", async () => {
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      const user = request.messages.find((message) => message.role === "user")?.content ?? "";
      const marker = "Untrusted review context:\n";
      const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
        followUpReferences: string[];
      };
      return {
        kind: "message",
        content: JSON.stringify({
          ...evaluatedResponse(request),
          followUps: context.followUpReferences.map((reference, index) => ({
            id: `follow-up-${index}`,
            reference,
            outcome: "unresolved",
            rationale: "必要的调用条件仍不可用。",
            evidenceIds: [],
          })),
        }),
      };
    },
  };
  const previous = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items; }" },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!previous.ok) throw new Error(JSON.stringify(previous.issues));
  const result = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items.slice(0, 20); }" },
      opinions: [{ id: "caller-boundary", text: "调用方是否也限制了条数？" }],
      previousReport: previous.value,
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.execution?.attempts[0]?.status).toBe("completed");
  expect(result.value.result?.followUps.map((observation) => observation.outcome)).toEqual([
    "unresolved",
    "unresolved",
  ]);
  expect(result.value.status).toBe("partial");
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

test("terminal LF, CRLF and CR in requirements and opinions do not invalidate their source ranges", async () => {
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      const response = evaluatedResponse(request);
      return {
        kind: "message",
        content: JSON.stringify({
          ...response,
          followUps: [
            {
              id: "opinion-check",
              reference: "opinion:limit",
              outcome: "supported",
              rationale: "可见实现直接返回全部元素。",
              evidenceIds: response.verdicts[0]?.evidenceIds ?? [],
            },
          ],
        }),
      };
    },
  };
  for (const ending of ["\n", "\r\n", "\r"]) {
    const result = await evaluateCode(
      {
        target: { kind: "snippet", text: "function list(items) { return items; }" },
        requirements: [`最多返回 20 条${ending}`],
        opinions: [{ id: "limit", text: `实现未限制返回条数${ending}` }],
      },
      { model, method, limits: { maxContextRounds: 0 } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.status).toBe("completed");
    expect(result.value.execution?.attempts[0]?.status).toBe("completed");
    expect(result.value.plan?.requirements[0]?.text).toBe(`最多返回 20 条${ending}`);
    expect(
      result.value.source.items
        .filter((item) => item.role === "requirement" || item.role === "opinion")
        .map((item) => item.endLine),
    ).toEqual([1, 1]);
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
