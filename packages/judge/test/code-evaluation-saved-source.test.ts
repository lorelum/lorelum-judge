import { expect, test } from "bun:test";
import { recoverySourceIdentity, validateCodeEvaluationReport } from "@lorelum/judge-protocol";
import { type EvaluationPorts, evaluateCode, matchesSavedPullSource } from "../src/index.js";
import { SourceCollector } from "../src/sources/shared.js";
import { evaluatedResponse, method, preparation } from "./code-evaluation.fixtures.js";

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
    const recoverable = unit !== "ambiguous" && selector === "absent";
    expect(supplements).toBe(recoverable ? 1 : 0);
    const supplement = result.value.evidenceRecovery;
    if (!recoverable) expect(supplement).toBeUndefined();
    else {
      expect(supplement?.observation).toMatchObject({ quote, interpretation });
      expect(supplement?.item.version).toBe(head);
      expect(supplement!.item.startLine).toBeGreaterThan(90);
      expect(supplement!.item.endLine - supplement!.item.startLine).toBeLessThan(24);
      {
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
