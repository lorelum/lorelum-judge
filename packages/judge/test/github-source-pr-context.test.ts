import { expect, test } from "bun:test";
import { validateCodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import { evaluateCode } from "../src/index.js";
import { blob, http } from "./github-source.fixtures.js";

test("a bounded PR evaluation follows a re-export across two context rounds", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const before = blob(`// ${"old ".repeat(80)}\nexport const score = 0;\n`);
  const after = blob("export const score = normalize(12);\n");
  const barrel = blob('export { normalize } from "./normalize-core";\n');
  const definition = "export const normalize = (n: number) => n / 12;";
  const caller = blob(`${"\n".repeat(624)}${definition}\n`);
  const docs = blob("Benchmark notes\n");
  const treeEntry = (path: string, data: { sha: string; size: number }) => ({
    path,
    sha: data.sha,
    size: data.size,
    type: "blob",
    mode: "100644",
  });
  const routes = {
    "/repos/up/project/pulls/3": {
      base: { sha: base },
      head: { sha: head, repo: { full_name: "up/project" } },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
    [`/repos/up/project/git/trees/${base}?recursive=1`]: {
      tree: [
        treeEntry("score.ts", before),
        treeEntry("normalize.ts", barrel),
        treeEntry("normalize-core.ts", caller),
      ],
    },
    [`/repos/up/project/git/trees/${head}?recursive=1`]: {
      tree: [
        ...["a", "b", "c", "d", "z"].map((name) => treeEntry(`${name}.md`, docs)),
        treeEntry("score.ts", after),
        treeEntry("normalize.ts", barrel),
        treeEntry("normalize-core.ts", caller),
      ],
    },
    [`/repos/up/project/git/blobs/${before.sha}`]: before,
    [`/repos/up/project/git/blobs/${after.sha}`]: after,
    [`/repos/up/project/git/blobs/${barrel.sha}`]: barrel,
    [`/repos/up/project/git/blobs/${caller.sha}`]: caller,
    [`/repos/up/project/git/blobs/${docs.sha}`]: docs,
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
  };
  const model: ModelPort = {
    async generate(request) {
      const user = request.messages.find((message) => message.role === "user")?.content ?? "";
      if (request.messages[0]?.content.includes("You prepare")) {
        if (request.stepIndex >= 2) throw new Error("No capacity for a third preparation call.");
        const readBudget = Number(/"maxReads":(\d+)/u.exec(user)?.[1]);
        const paths =
          request.stepIndex === 0
            ? ["normalize.ts", "z.md"]
            : request.stepIndex === 1 && user.includes('from "./normalize-core"')
              ? ["normalize-core.ts"]
              : [];
        return {
          kind: "message",
          content: JSON.stringify({
            task: "change",
            focus: [],
            standards: ["behavior"],
            requirements: [],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({ id, reason: "Only inspect the normalization behavior." }),
            ),
            reads: paths.slice(0, readBudget).map((path) => ({
              session: 0,
              request: {
                kind: "read",
                path,
                ...(path === "normalize-core.ts" ? {} : { startLine: 1, endLine: 1 }),
              },
            })),
          }),
        };
      }
      const marker = "Untrusted review context:\n";
      expect(user.slice(0, user.lastIndexOf(marker))).toContain(`625:${definition}`);
      const { sources } = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
        sources: { id: string; path: string; side: string }[];
      };
      const normalized = sources.find((item) => item.path === "normalize-core.ts");
      const changed = sources.find((item) => item.path === "score.ts" && item.side === "new");
      return {
        kind: "message",
        content: JSON.stringify({
          schema: "lorelum.judge.review-result/v2",
          verdicts: [
            {
              schema: "lorelum.judge.verdict/v1",
              criterionId: "behavior",
              verdict: "strong",
              evidenceIds: [changed?.id, normalized?.id],
              rationale: "The changed caller passes 12 and the normalization divides by 12.",
            },
          ],
          summary: [],
          problems: [],
          pending: [],
          followUps: [],
        }),
      };
    },
  };
  const report = await evaluateCode(
    {
      target: "https://github.com/up/project/pull/3",
      request: "Check what normalize(12) returns.",
    },
    {
      model,
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "caller-evidence" },
      },
      allowModelDisclosure: true,
      limits: { maxContextRounds: 2, evidenceBudget: 3_220 },
      sources: { github: { fetch: http(routes) }, limits: { maxFiles: 9 } },
    },
  );
  if (!report.ok) throw new Error(JSON.stringify(report.issues));
  const { value } = report;
  expect(value.status).toBe("partial");
  expect(value.source.items).toHaveLength(9);
  expect(value.source.omitted).toContain("z.md");
  const evidence = value.source.items.find((item) => item.path === "normalize-core.ts");
  expect(evidence).toMatchObject({
    version: head,
    side: "new",
    startLine: 1,
    endLine: 625,
    complete: true,
  });
  const manifest = value.execution?.attempts[0]?.evidenceBundle;
  expect(manifest?.items.find((item) => item.id === evidence?.id)?.render?.state).toBe("rendered");
  expect(value.result?.verdicts[0]?.evidenceIds).toContain(evidence?.id);
});

test("final evidence gaps get one pinned, quoted reassessment, never a second full review", async () => {
  const base = "a".repeat(40),
    head = "b".repeat(40);
  const target = "https://github.com/up/project/pull/2";
  const api = blob("export const read = () => null;");
  const quote = "  return read() ?? fallback;";
  const consumer = blob(`function dispatch() {\n${quote}\n}`);
  const entry = (path: string, data: typeof api) => ({
    path,
    size: data.size,
    sha: data.sha,
    type: "blob",
    mode: "100644",
  });
  const caller = entry("app/dispatch.ts", consumer);
  const routes = {
    "/repos/up/project/pulls/2": {
      base: { sha: base },
      head: { sha: head, repo: { full_name: "up/project" } },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
    [`/repos/up/project/git/trees/${base}?recursive=1`]: { tree: [caller] },
    [`/repos/up/project/git/trees/${head}?recursive=1`]: { tree: [caller, entry("api.ts", api)] },
    [`/repos/up/project/git/blobs/${api.sha}`]: api,
    [`/repos/up/project/git/blobs/${consumer.sha}`]: consumer,
    "/repos/up/project/issues/2/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/2/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/2/comments?per_page=100&page=1": [],
  };
  for (const mode of [
    "answer",
    "invented-quote",
    "author",
    "outside",
    "no-budget",
    "already-shown",
  ] as const) {
    const network: string[] = [];
    const calls: string[] = [];
    const read = {
      path:
        mode === "outside"
          ? "../other/private.ts"
          : mode === "already-shown"
            ? "api.ts"
            : caller.path,
      side: "new",
      startLine: mode === "already-shown" ? 1 : 2,
      endLine: mode === "already-shown" ? 1 : 2,
    };
    const result = await evaluateCode(
      { target, request: "Does a missing value reach the user?" },
      {
        method: {
          kind: "llm",
          provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
          endpointIdentity: `sha256:${"a".repeat(64)}`,
          model: { provider: "offline", name: "gap-test" },
        },
        limits: { maxContextRounds: mode === "no-budget" ? 0 : 1, maxRequestsPerRound: 2 },
        allowModelDisclosure: true,
        sources: { github: { fetch: http(routes, network) } },
        model: {
          async generate(request) {
            const system = request.messages[0]!.content;
            const user = request.messages[1]!.content;
            if (system.includes("You prepare")) {
              calls.push("prepare");
              return {
                kind: "message",
                content: JSON.stringify({
                  task: "change",
                  focus: [],
                  standards: ["behavior"],
                  excluded: [
                    "boundaries",
                    "security",
                    "concurrency",
                    "performance",
                    "maintenance",
                  ].map((id) => ({ id, reason: "behavior only" })),
                  requirements: [],
                  reads: [],
                }),
              };
            }
            if (system.includes("Reassess only")) {
              calls.push("supplement");
              expect(user).toContain(`2:${quote}`);
              return {
                kind: "message",
                content: JSON.stringify({
                  interpretation: "调用方提供了回退值。",
                  startLine: 2,
                  endLine: 2,
                  quote: mode === "invented-quote" ? "  throw Error();" : quote,
                }),
              };
            }
            calls.push("formal");
            expect(user).not.toContain(quote);
            const gap = {
              id: "q",
              criterionId: "behavior",
              question: "空值如何处理？",
              reason: "决定调用者是否失败。",
              evidenceIds: [],
            };
            return {
              kind: "message",
              content: JSON.stringify({
                schema: "lorelum.judge.review-result/v2",
                verdicts: [
                  {
                    schema: "lorelum.judge.verdict/v1",
                    criterionId: "behavior",
                    verdict: "unknown",
                    rationale: "Caller not verified.",
                    evidenceIds: [],
                  },
                ],
                summary: [],
                problems: [],
                pending:
                  mode === "author"
                    ? [{ ...gap, kind: "author" }]
                    : [
                        { ...gap, kind: "evidence", read },
                        { ...gap, id: "second", kind: "evidence", read },
                      ],
                followUps: [],
              }),
            };
          },
        },
      },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const report = result.value;
    const fetched = mode === "answer" || mode === "invented-quote";
    expect(network.filter((url) => url.endsWith(`/blobs/${consumer.sha}`))).toHaveLength(
      fetched ? 1 : 0,
    );
    expect(calls).toEqual(fetched ? ["prepare", "formal", "supplement"] : ["prepare", "formal"]);
    expect(report.status).toBe("partial");
    expect(report.result?.verdicts[0]?.verdict).toBe("unknown");
    expect(report.source.items.some((item) => item.path === caller.path)).toBe(false);
    if (mode === "author") expect(result.text).toContain("需要作者决定");
    if (!fetched) {
      expect(report.evidenceRecovery).toBeUndefined();
      if (mode !== "author") expect(result.text).toContain("补读记录：");
      continue;
    }
    const supplement = report.evidenceRecovery!;
    expect(supplement).toMatchObject({
      pendingId: "q",
      planIdentity: report.planIdentity,
      formalInputIdentity: report.execution?.inputIdentity,
      item: {
        path: caller.path,
        version: head,
        side: "new",
        startLine: 2,
        endLine: 2,
        text: quote,
      },
    });
    expect(supplement.sourceIdentity).not.toBe(report.sourceIdentity);
    expect(validateCodeEvaluationReport(report).ok).toBe(true);
    if (mode === "answer") {
      expect(supplement.observation?.quote).toBe(quote);
      expect(
        validateCodeEvaluationReport({
          ...report,
          evidenceRecovery: {
            ...supplement,
            observation: { ...supplement.observation, quote: "invented" },
          },
        }).ok,
      ).toBe(false);
    } else {
      expect(supplement.observation).toBeUndefined();
      expect(result.text).not.toContain("调用方提供了回退值。");
    }
  }
});

test("a late changed implementation and its unchanged caller reach the formal PR evaluation", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const oldHandler = blob("export function load() { return null; }\n");
  const handlerLine = "export function load() { throw new BusyError(); }";
  const handler = blob(`${handlerLine}\n`);
  const callerLine = "  try { return load(); } catch (error) { return retry(error); }";
  const caller = blob(
    `import { load } from "./z-storage";\nfunction dispatch() {\n${callerLine}\n}\n`,
  );
  const filler = blob(`// ${"earlier implementation ".repeat(100)}\n`);
  const oldFiller = blob(`// ${"older implementation ".repeat(100)}\n`);
  const notes = blob("Updated documentation\n");
  const entry = (path: string, data: { sha: string; size: number }) => ({
    path,
    sha: data.sha,
    size: data.size,
    type: "blob",
    mode: "100644",
  });
  const earlier = ["a", "b", "c", "d", "e", "f"];
  const routes = {
    "/repos/up/project/pulls/3": {
      base: { sha: base },
      head: { sha: head, repo: { full_name: "up/project" } },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
    [`/repos/up/project/git/trees/${base}?recursive=1`]: {
      tree: [
        ...earlier.map((name) => entry(`src/${name}.ts`, oldFiller)),
        entry("src/z-storage.ts", oldHandler),
        entry("src/dispatch.ts", caller),
      ],
    },
    [`/repos/up/project/git/trees/${head}?recursive=1`]: {
      tree: [
        ...Array.from({ length: 70 }, (_, i) => entry(`docs/notes-${i}.md`, notes)),
        ...earlier.map((name) => entry(`src/${name}.ts`, filler)),
        entry("src/z-storage.ts", handler),
        entry("src/dispatch.ts", caller),
      ],
    },
    ...Object.fromEntries(
      [filler, caller, handler, oldFiller, oldHandler, notes].map((data) => [
        `/repos/up/project/git/blobs/${data.sha}`,
        data,
      ]),
    ),
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
  };
  const observed: string[] = [];
  const preparationMessages: string[] = [];
  let formal = "";
  const model: ModelPort = {
    async generate(request) {
      const user = request.messages.find((message) => message.role === "user")?.content ?? "";
      if (request.messages[0]?.content.includes("You prepare")) {
        preparationMessages.push(user);
        return {
          kind: "message",
          content: JSON.stringify({
            task: "change",
            focus: [],
            standards: ["behavior"],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({ id, reason: "Check dispatch behavior." }),
            ),
            requirements: [],
            reads: [
              {
                session: 0,
                request: {
                  kind: "read",
                  path: request.stepIndex === 0 ? "src/z-storage.ts" : "src/dispatch.ts",
                  ...(request.stepIndex === 0 ? { side: "current" } : {}),
                },
              },
            ],
          }),
        };
      }
      const marker = "Untrusted review context:\n";
      formal = user.slice(0, user.lastIndexOf(marker));
      const { sources } = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
        sources: { id: string; path: string }[];
      };
      return {
        kind: "message",
        content: JSON.stringify({
          schema: "lorelum.judge.review-result/v2",
          verdicts: [
            {
              schema: "lorelum.judge.verdict/v1",
              criterionId: "behavior",
              verdict: "strong",
              evidenceIds: sources
                .filter(({ path }) => path === "src/dispatch.ts" || path === "src/z-storage.ts")
                .map(({ id }) => id),
              rationale: "Dispatch catches the storage exception and returns the retry result.",
            },
          ],
          summary: [],
          problems: [],
          pending: [],
          followUps: [],
        }),
      };
    },
  };
  const result = await evaluateCode(
    {
      target: "https://github.com/up/project/pull/3",
      request: "Check storage errors at dispatch.",
    },
    {
      model,
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "caller-evidence" },
      },
      allowModelDisclosure: true,
      limits: { maxContextRounds: 2, evidenceBudget: 280 },
      sources: { github: { fetch: http(routes, observed) }, limits: { maxFiles: 9 } },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(preparationMessages).toHaveLength(2);
  expect(preparationMessages[0]).toContain('"dispatch.ts"');
  expect(preparationMessages[0]).toContain('"readSides":["old","new"]');
  expect(preparationMessages[0]).toContain('"z-storage.ts"');
  expect(preparationMessages[0]).not.toContain(handlerLine);
  expect(preparationMessages[1]).toContain(`1:${handlerLine}`);
  expect(formal).toContain(`1:${handlerLine}`);
  expect(formal).toContain(`3:${callerLine}`);
  expect(result.value.source.items).toHaveLength(9);
  const changed = result.value.source.items.find(({ path }) => path === "src/z-storage.ts");
  const consumer = result.value.source.items.find(({ path }) => path === "src/dispatch.ts");
  if (!changed || !consumer) throw new Error("selected target or caller missing from snapshot");
  expect(changed).toMatchObject({ role: "target", side: "new", version: head });
  expect(consumer).toMatchObject({ role: "context", side: "new", version: head });
  expect(result.value.result?.verdicts[0]?.evidenceIds).toEqual([changed.id, consumer.id]);
  expect(result.value.status).toBe("partial");
  expect(result.value.source.omitted).toContain("docs/notes-0.md");
  expect(observed.filter((url) => url.includes("/git/blobs/"))).toEqual(
    [filler, handler, caller].map((data) => `/repos/up/project/git/blobs/${data.sha}`),
  );
});
