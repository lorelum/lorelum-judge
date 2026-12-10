import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { validateCodeEvaluationReport } from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import { evaluateCode } from "../src/index.js";
import { collectGithubSource } from "../src/sources/github.js";

function blob(text: string | Uint8Array) {
  const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text);
  return {
    sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
    size: bytes.length,
    encoding: "base64",
    content: bytes.toString("base64"),
  };
}
function http(routes: Record<string, unknown>, observed: string[] = []): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    expect(url.origin).toBe("https://api.github.com");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    const key = url.pathname + url.search;
    observed.push(key);
    const row = routes[key];
    return new Response(JSON.stringify(row ?? { message: "Not found" }), {
      status: row === undefined ? 404 : 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
}

test("fork PR uses merge-base trees, recovers a truncated tree and binds inline opinions and requirements", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const mergeBase = "c".repeat(40);
  const subtree = "d".repeat(40);
  const old = blob("old behavior\n");
  const current = blob("new behavior\n");
  const pull = {
    title: "Change",
    body: "Fixes #7",
    base: { sha: base },
    head: { sha: head, repo: { full_name: "fork/project" } },
  };
  const routes: Record<string, unknown> = {
    "/repos/up/project/pulls/3": pull,
    [`/repos/up/project/compare/${base}...fork%3A${head}`]: {
      merge_base_commit: { sha: mergeBase },
    },
    [`/repos/up/project/git/trees/${mergeBase}?recursive=1`]: {
      tree: [{ path: "src/a.ts", sha: old.sha, type: "blob", mode: "100644", size: old.size }],
      truncated: false,
    },
    [`/repos/fork/project/git/trees/${head}?recursive=1`]: { tree: [], truncated: true },
    [`/repos/fork/project/git/trees/${head}`]: {
      tree: [{ path: "src", sha: subtree, type: "tree", mode: "040000" }],
    },
    [`/repos/fork/project/git/trees/${subtree}`]: {
      tree: [{ path: "a.ts", sha: current.sha, type: "blob", mode: "100644", size: current.size }],
    },
    [`/repos/up/project/git/blobs/${old.sha}`]: old,
    [`/repos/fork/project/git/blobs/${current.sha}`]: current,
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [
      {
        id: 44,
        body: "Check the boundary",
        path: "src/a.ts",
        commit_id: head,
        line: 1,
        side: "RIGHT",
      },
    ],
    "/repos/up/project/issues/7": { title: "Requirement", body: "Must preserve the boundary" },
    "/repos/up/project/issues/7/comments?per_page=100&page=1": [],
  };
  const observed: string[] = [];
  const session = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project/pull/3#discussion_r44" },
    { github: { fetch: http(routes, observed) } },
  );
  expect(session.snapshot.issues).toEqual([]);
  expect(session.snapshot.comparisons[0]).toMatchObject({ base, head, mergeBase });
  expect(
    session.snapshot.items
      .filter((item) => item.path === "src/a.ts")
      .map((item) => [item.side, item.version, item.text]),
  ).toEqual([
    ["new", head, "new behavior\n"],
    ["old", mergeBase, "old behavior\n"],
  ]);
  expect(
    session.snapshot.items.some(
      (item) => item.role === "opinion" && item.text.includes("Check the boundary"),
    ),
  ).toBe(true);
  expect(
    session.snapshot.items.some(
      (item) => item.role === "requirement" && item.text.includes("Must preserve the boundary"),
    ),
  ).toBe(true);
  routes["/repos/up/project/issues/7"] = {
    title: "Requirement",
    body: "New incompatible requirement",
  };
  await session.verify();
  expect(session.snapshot.consistent).toBe(false);
  expect(
    session.snapshot.issues.some(
      (item) =>
        item.code === "source_changed" && item.source === "https://github.com/up/project/issues/7",
    ),
  ).toBe(true);
  routes["/repos/up/project/pulls/3"] = { ...pull, head: { sha: "e".repeat(40) } };
  await session.verify();
  expect(session.snapshot.consistent).toBe(false);
  expect(
    session.snapshot.issues.some(
      (item) =>
        item.code === "source_changed" &&
        item.source === "https://github.com/up/project/pull/3#discussion_r44",
    ),
  ).toBe(true);
  expect(observed.some((path) => path.includes("/pulls/3/files"))).toBe(false);
});

test("planner failure records moved PR pins instead of seeding a seemingly verified snapshot", async () => {
  const target = "https://github.com/up/project/pull/1";
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const code = blob("export const value = 1;\n");
  const pull = { base: { sha: base }, head: { sha: head, repo: { full_name: "up/project" } } };
  const routes = {
    "/repos/up/project/pulls/1": pull,
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
    [`/repos/up/project/git/trees/${base}?recursive=1`]: { tree: [] },
    [`/repos/up/project/git/trees/${head}?recursive=1`]: {
      tree: [{ path: "a.ts", sha: code.sha, type: "blob", mode: "100644", size: code.size }],
    },
    [`/repos/up/project/git/blobs/${code.sha}`]: code,
    "/repos/up/project/issues/1/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/1/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/1/comments?per_page=100&page=1": [],
  };
  const result = await evaluateCode(
    { target },
    {
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "failed-plan" },
      },
      allowModelDisclosure: true,
      sources: { github: { fetch: http(routes) } },
      model: {
        async generate() {
          pull.head.sha = "c".repeat(40);
          throw new Error("planner unavailable");
        },
      },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("failed");
  expect(result.value.source.comparisons[0]?.head).toBe(head);
  expect(result.value.source.consistent).toBe(false);
  expect(result.value.source.issues.some(({ code }) => code === "source_changed")).toBe(true);
});

test("a bounded fork PR prioritizes implementation and reuses verified bytes across a rename", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const moved = blob("unchanged content\n");
  const extra = blob("outside the output budget\n");
  const entry = (path: string, { sha, size }: { sha: string; size: number }) => ({
    path,
    sha,
    size,
    type: "blob",
    mode: "100644",
  });
  const observed: string[] = [];
  const pull = "/repos/up/project/pulls/3";
  const routes = {
    [pull]: { base: { sha: base }, head: { sha: head, repo: { full_name: "fork/project" } } },
    [`/repos/up/project/compare/${base}...fork%3A${head}`]: { merge_base_commit: { sha: base } },
    [`/repos/up/project/git/trees/${base}?recursive=1`]: { tree: [entry("a.ts", moved)] },
    [`/repos/fork/project/git/trees/${head}?recursive=1`]: {
      tree: [entry("README.md", extra), entry("b.ts", moved)],
    },
    [`/repos/up/project/git/blobs/${moved.sha}`]: moved,
    [`/repos/fork/project/git/blobs/${moved.sha}`]: moved,
    [`/repos/fork/project/git/blobs/${extra.sha}`]: extra,
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
  };
  const session = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project/pull/3" },
    { github: { fetch: http(routes, observed) }, limits: { maxFiles: 3, maxRequests: 9 } },
  );
  await session.verify();
  expect(observed.filter((path) => path.includes("/git/blobs/"))).toEqual([
    `/repos/fork/project/git/blobs/${moved.sha}`,
  ]);
  expect(observed).toHaveLength(9);
  expect(observed.at(-1)).toBe(pull);
  expect(session.snapshot.items.filter((item) => item.role === "target")).toMatchObject([
    { path: "b.ts", side: "new", version: head, text: "unchanged content\n" },
    { path: "a.ts", side: "old", version: base, text: "unchanged content\n" },
  ]);
  expect(session.snapshot.comparisons[0]).toMatchObject({
    deletedPaths: ["a.ts"],
    addedPaths: ["README.md", "b.ts"],
  });
  expect(session.snapshot.omitted).toEqual(["README.md"]);
  expect(session.snapshot.issues.map(({ code }) => code)).toEqual(["byte_or_file_limit"]);
});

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
              ...(request.stepIndex === 0
                ? [{ session: 0, request: { kind: "read", path: "docs/notes-0.md" } }]
                : []),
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

test("a bulky workspace PR uses one compact selection and formally cites its pinned unchanged caller", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const callerPath = "src/dispatch.ts";
  const callerLine = "export function dispatch() { return load() ?? retry(); }";
  const caller = blob(callerLine);
  const lateMarker = "export const endOfChangedImplementation = true;";
  const preamble = `// ${"license ".repeat(240)}\n`;
  const loadLine = "export function load() { return null; }";
  const before = blob(`${preamble}export function load() { return 42; }`);
  const change = blob(
    `${preamble}${loadLine}\n// ${"implementation ".repeat(7_000)}\n${lateMarker}`,
  );
  const entry = (path: string, { sha, size }: { sha: string; size: number }) => ({
    path,
    sha,
    size,
    type: "blob",
    mode: "100644",
  });
  const unchanged = [
    ...Array.from({ length: 1_000 }, (_, i) => entry(`docs/archive/reference-${i}.md`, caller)),
    entry(callerPath, caller),
  ];
  const requirement = "Dispatch must retry after a null load.";
  const opinion = "Does the caller still retry?";
  const observed: string[] = [];
  const fetch = http(
    {
      "/repos/up/project/pulls/3": {
        body: "Fixes #7",
        base: { sha: base },
        head: { sha: head, repo: { full_name: "up/project" } },
      },
      [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
      [`/repos/up/project/git/trees/${base}?recursive=1`]: {
        tree: [...unchanged, entry("src/load.ts", before)],
      },
      [`/repos/up/project/git/trees/${head}?recursive=1`]: {
        tree: [...unchanged, entry("src/load.ts", change)],
      },
      [`/repos/up/project/git/blobs/${change.sha}`]: change,
      [`/repos/up/project/git/blobs/${before.sha}`]: before,
      [`/repos/up/project/git/blobs/${caller.sha}`]: caller,
      "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
      "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
      "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
      "/repos/up/project/issues/7": { body: requirement },
      "/repos/up/project/issues/7/comments?per_page=100&page=1": [],
    },
    observed,
  );
  const calls: { stage: string; bytes: number }[] = [];
  const result = await evaluateCode(
    {
      target: "https://github.com/up/project/pull/3",
      request: "核实调用方行为及关联 issue 的要求。",
      opinions: [{ id: "dispatch", text: opinion }],
    },
    {
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "compact-selection" },
      },
      allowModelDisclosure: true,
      sources: { github: { fetch } },
      limits: { maxContextRounds: 1, evidenceBudget: 112_000 },
      model: {
        async generate(request) {
          const user = request.messages.find(({ role }) => role === "user")?.content ?? "";
          const preparing = request.runId.startsWith("code-preparation-");
          calls.push({
            stage: preparing ? "selection" : "evaluation",
            bytes: Buffer.byteLength(JSON.stringify(request.messages)),
          });
          if (preparing) {
            expect(user).toContain('"dispatch.ts"');
            expect(user).toContain(requirement);
            expect(user).toContain(opinion);
            expect(user).toContain(loadLine);
            expect(user).not.toContain(lateMarker);
            const marker = "Source inventory (untrusted data):\n";
            const inventoryText = user.slice(user.indexOf(marker) + marker.length);
            const inventory = JSON.parse(inventoryText.slice(0, inventoryText.indexOf("\n\n"))) as {
              items: { id?: string; role: string }[];
              unlistedPaths: number;
            };
            expect(inventory.unlistedPaths).toBeGreaterThan(0);
            const source = inventory.items.find(({ role }) => role === "requirement")?.id;
            return {
              kind: "message",
              content: JSON.stringify({
                task: "verify",
                focus: [],
                standards: ["behavior"],
                excluded: [
                  "boundaries",
                  "security",
                  "concurrency",
                  "performance",
                  "maintenance",
                ].map((id) => ({ id, reason: "核实调用方行为。" })),
                requirements: [{ text: requirement, source }],
                reads: [{ session: 0, request: { kind: "read", path: callerPath } }],
              }),
            };
          }
          const [evidence, context] = user.split("Untrusted review context:\n");
          expect(evidence).toContain(callerLine);
          expect(evidence).toContain(lateMarker);
          expect(evidence).toContain(opinion);
          const { sources, followUpReferences } = JSON.parse(context ?? "") as {
            sources: { id: string; path: string; side: string }[];
            followUpReferences: string[];
          };
          const ids = sources
            .filter(
              ({ path, side }) => side === "new" && (path === callerPath || path === "src/load.ts"),
            )
            .map(({ id }) => id);
          return {
            kind: "message",
            content: JSON.stringify({
              schema: "lorelum.judge.review-result/v2",
              verdicts: ["behavior", "derived-1"].map((criterionId) => ({
                schema: "lorelum.judge.verdict/v1",
                criterionId,
                verdict: criterionId === "behavior" ? "strong" : "met",
                evidenceIds: ids,
                rationale: "调用方在空值时重试。",
              })),
              summary: [],
              problems: [],
              pending: [],
              followUps: followUpReferences.map((reference) => ({
                id: "caller",
                reference,
                outcome: "supported",
                rationale: "dispatch 在 load 返回空值时执行 retry。",
                evidenceIds: ids,
              })),
            }),
          };
        },
      },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(calls.map(({ stage }) => stage)).toEqual(["selection", "evaluation"]);
  expect(calls[0]!.bytes).toBeLessThan(30_000);
  expect(calls[1]!.bytes).toBeGreaterThan(100_000);
  expect(calls[0]!.bytes).toBeLessThan(calls[1]!.bytes / 3);
  expect(result.value.plan?.task).toBe("verify");
  expect(result.value.plan?.requirements[0]?.text).toBe(requirement);
  const selected = result.value.source.items.find(({ path }) => path === callerPath);
  expect(selected).toMatchObject({ role: "context", side: "new", version: head, text: callerLine });
  expect(result.value.result?.followUps[0]?.evidenceIds).toContain(selected?.id);
  expect(result.value.status).toBe("completed");
  expect(observed.filter((path) => path === "/repos/up/project/pulls/3")).toHaveLength(3);
});

test("one PR selection reaches an imported validator, an external production fallback and the baseline ledger", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const changePath = "lib/upgrade/apply.ts";
  const validatorPath = "contracts/version.ts";
  const consumerPath = "services/worker/queue.ts";
  const ledgerPath = "db/migrations/meta/_journal.json";
  const preamble = `// ${"copyright ".repeat(400)}\n`;
  const change = `${preamble}import { checkVersion } from "../../contracts/version.js";\nexport function applyRevision(v: number) { return checkVersion(v); }`;
  const validator =
    "export function checkVersion(v: number) { if (v < 1) throw new Error('version'); return v; }";
  const fallback = "try { return applyRevision(v); } catch { return previousRevision(); }";
  const consumer = `import { applyRevision } from "../../lib/upgrade/apply.js";\nexport function process(v: number, previousRevision: () => number) {\n${"// queue plumbing\n".repeat(160)}${fallback}\n}`;
  const oldLedger = '{"entries":["create"]}';
  const newLedger = '{"entries":["create","upgrade"]}';
  const routes: Record<string, unknown> = {
    "/repos/up/project/pulls/8": {
      base: { sha: base },
      head: { sha: head, repo: { full_name: "up/project" } },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
    "/repos/up/project/issues/8/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/8/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/8/comments?per_page=100&page=1": [],
  };
  const entry = (path: string, text: string) => {
    const data = blob(text);
    routes[`/repos/up/project/git/blobs/${data.sha}`] = data;
    return { path, sha: data.sha, size: data.size, type: "blob", mode: "100644" };
  };
  const unchanged = [
    ...Array.from({ length: 900 }, (_, i) =>
      entry(`lib/upgrade/internal-policy-${i}.ts`, "// unrelated"),
    ),
    ...Array.from({ length: 25 }, (_, i) =>
      entry(`services/worker/tests/case-${i}.ts`, `// case ${i}`),
    ),
    entry(validatorPath, validator),
    entry(consumerPath, consumer),
  ];
  for (const version of [base, head]) {
    routes[`/repos/up/project/git/trees/${version}?recursive=1`] = {
      tree: [
        ...unchanged,
        entry(
          changePath,
          version === base
            ? `${preamble}export function applyRevision(v: number) { return v; }`
            : change,
        ),
        entry(ledgerPath, version === base ? oldLedger : newLedger),
        ...(version === head
          ? [entry("db/migrations/upgrade.sql", "ALTER TABLE jobs ADD revision INT;")]
          : []),
      ],
    };
  }
  const calls: string[] = [];
  const network: string[] = [];
  const result = await evaluateCode(
    { target: "https://github.com/up/project/pull/8" },
    {
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "trace" },
      },
      allowModelDisclosure: true,
      sources: { github: { fetch: http(routes, network) } },
      // The first selected whole file fits alone, but would hide its consumers.
      limits: { maxContextRounds: 1, evidenceBudget: 4_200 },
      model: {
        async generate(request) {
          const user = request.messages.find(({ role }) => role === "user")!.content;
          if (request.runId.startsWith("code-preparation-")) {
            calls.push("selection");
            const inventory = JSON.parse(
              user.split("Source inventory (untrusted data):\n")[1]!.split("\n\n")[0]!,
            );
            expect(inventory.unlistedPaths).toBeGreaterThan(0);
            expect(inventory.discoveredByPathPrefix["services/worker/"]).toContain("queue.ts");
            expect(inventory.discoveredByPathPrefix["db/migrations/meta/"]).toContain(
              "_journal.json",
            );
            const target = inventory.items.find(
              (row: { path: string; side: string }) =>
                row.path === changePath && row.side === "new",
            );
            expect(target.importCandidates).toContain(validatorPath);
            const changedLine = target.changeWindows[0].changeLine;
            expect(changedLine).toBe(2);
            expect(user).toContain("applyRevision");
            expect(user).not.toContain(validator);
            expect(user).not.toContain(fallback);
            return {
              kind: "message",
              content: JSON.stringify({
                task: "change",
                focus: [],
                standards: ["behavior"],
                requirements: [],
                excluded: [
                  "boundaries",
                  "security",
                  "concurrency",
                  "performance",
                  "maintenance",
                ].map((id) => ({ id, reason: "Check upgrade behavior." })),
                reads: [
                  { kind: "read", path: changePath },
                  { kind: "read", path: target.importCandidates[0] },
                  { kind: "search", path: "services/worker", query: "applyRevision" },
                  { kind: "read", path: ledgerPath, side: "old" },
                  { kind: "read", path: ledgerPath, side: "new" },
                  { kind: "read", path: "db/migrations/upgrade.sql" },
                  {
                    kind: "read",
                    path: changePath,
                    startLine: changedLine,
                    endLine: changedLine + 1,
                  },
                ].map((read) => ({ session: 0, request: read })),
              }),
            };
          }
          calls.push("formal");
          const [evidence, context] = user.split("Untrusted review context:\n");
          for (const text of [
            validator,
            fallback,
            oldLedger,
            newLedger,
            "ADD revision INT",
            "return checkVersion(v)",
          ])
            expect(evidence).toContain(text);
          const sources = JSON.parse(context!).sources as {
            id: string;
            path: string;
            side: string;
          }[];
          return {
            kind: "message",
            content: JSON.stringify({
              schema: "lorelum.judge.review-result/v2",
              verdicts: [
                {
                  schema: "lorelum.judge.verdict/v1",
                  criterionId: "behavior",
                  verdict: "adequate",
                  rationale: "无效版本触发回退；新旧登记清单可见，不代表实际运行过升级。",
                  evidenceIds: sources
                    .filter(({ path }) => [consumerPath, validatorPath, ledgerPath].includes(path))
                    .map(({ id }) => id),
                },
              ],
              summary: [],
              problems: [],
              pending: [],
              followUps: [],
            }),
          };
        },
      },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(calls).toEqual(["selection", "formal"]);
  expect(result.value.execution?.attempts[0]?.status).toBe("completed");
  const cited = result.value.source.items.filter(({ id }) =>
    result.value.result?.verdicts[0]?.evidenceIds.includes(id),
  );
  expect(cited.map(({ path, version }) => [path, version])).toEqual(
    expect.arrayContaining([
      [validatorPath, head],
      [consumerPath, head],
      [ledgerPath, base],
      [ledgerPath, head],
    ]),
  );
  expect(cited.find(({ path }) => path === consumerPath)).toMatchObject({
    role: "context",
    complete: false,
    startLine: 151,
    endLine: 164,
  });
  expect(network).not.toContain(`/repos/up/project/git/blobs/${blob("// unrelated").sha}`);
  expect(result.value.source.issues).toContainEqual(
    expect.objectContaining({
      code: "search_incomplete",
      source: "services/worker",
    }),
  );
  expect(network).not.toContain(`/repos/up/project/git/blobs/${blob("// case 24").sha}`);
});

test("one PR selection reads the late checkpoint comparison and its documented unit", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const routes: Record<string, unknown> = {
    "/repos/up/project/pulls/4": {
      base: { sha: base },
      head: { sha: head, repo: { full_name: "up/project" } },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: base } },
    [`/repos/up/project/git/trees/${base}?recursive=1`]: { tree: [] },
    "/repos/up/project/issues/4/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/4/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/4/comments?per_page=100&page=1": [],
  };
  const writer = "export const commit = (orders) => write({ storedTotal: orders.length });";
  const reader = "  if (snapshot.storedTotal !== countOrderLines()) return rebuild();";
  const contract = "One order can contain several lines. The checkpoint counts orders.";
  const codePath = "storage/reuse.ts";
  const specPath = "docs/checkpoints.md";
  routes[`/repos/up/project/git/trees/${head}?recursive=1`] = {
    tree: [
      [
        codePath,
        `${writer}\n${"// other storage code\n".repeat(330)}function reopen() {\n${reader}\n}`,
      ],
      [specPath, `${"Earlier documentation.\n".repeat(135)}## Checkpoint totals\n${contract}`],
    ].map(([path, text]) => {
      const data = blob(text!);
      routes[`/repos/up/project/git/blobs/${data.sha}`] = data;
      return { path, sha: data.sha, size: data.size, type: "blob", mode: "100644" };
    }),
  };
  const calls: string[] = [];
  const report = await evaluateCode(
    { target: "https://github.com/up/project/pull/4", request: "Check whether orders can reopen." },
    {
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "count-units" },
      },
      limits: { maxContextRounds: 1, maxRequestsPerRound: 2, evidenceBudget: 1_500 },
      allowModelDisclosure: true,
      sources: { github: { fetch: http(routes) } },
      model: {
        async generate(request) {
          const user = request.messages[1]!.content;
          if (request.runId.startsWith("code-preparation-")) {
            calls.push("prepare");
            const { items } = JSON.parse(
              user.split("Source inventory (untrusted data):\n")[1]!.split("\n\n")[0]!,
            ) as { items: { path: string; tailLocations?: [number, string][] }[] };
            const reads = [reader.trim(), "## Checkpoint totals"].map((prefix) => {
              const item = items.find((row) =>
                row.tailLocations?.some(([, line]) => line === prefix),
              )!;
              const n = item.tailLocations!.find(([, line]) => line === prefix)![0];
              return {
                session: 0,
                request: { kind: "read", path: item.path, startLine: n, endLine: n + 1 },
              };
            });
            return {
              kind: "message",
              content: JSON.stringify({
                task: "change",
                focus: [],
                standards: ["behavior"],
                requirements: [],
                reads,
                excluded: [
                  "boundaries",
                  "security",
                  "concurrency",
                  "performance",
                  "maintenance",
                ].map((id) => ({ id, reason: "检查复用行为。" })),
              }),
            };
          }
          calls.push("formal");
          const [evidence, context] = user.split("Untrusted review context:\n");
          expect(evidence).toContain(writer);
          expect(evidence).toContain(reader);
          expect(evidence).toContain(contract);
          const { sources } = JSON.parse(context!) as {
            sources: { id: string; path: string; startLine: number }[];
          };
          return {
            kind: "message",
            content: JSON.stringify({
              schema: "lorelum.judge.review-result/v2",
              verdicts: [
                {
                  schema: "lorelum.judge.verdict/v1",
                  criterionId: "behavior",
                  verdict: "weak",
                  rationale: "一个订单含多条明细时，写入的订单数与复核时的明细数不一致。",
                  evidenceIds: sources.map(({ id }) => id),
                },
              ],
              summary: [],
              problems: [],
              pending: [],
              followUps: [],
            }),
          };
        },
      },
    },
  );
  if (!report.ok) throw new Error(JSON.stringify(report.issues));
  expect(calls).toEqual(["prepare", "formal"]);
  expect(report.value.result?.verdicts[0]?.verdict).toBe("weak");
  const cited = report.value.source.items.filter(({ id }) =>
    report.value.result!.verdicts[0]!.evidenceIds.includes(id),
  );
  expect(cited).toContainEqual(
    expect.objectContaining({ path: codePath, startLine: 333, version: head }),
  );
  expect(cited).toContainEqual(
    expect.objectContaining({ path: specPath, startLine: 136, version: head }),
  );
});

test("fast PR review sees sibling registrations and the actual old/new gate around a late rewrite", async () => {
  const base = "a".repeat(40),
    head = "b".repeat(40),
    mergeBase = "c".repeat(40);
  const target = "src/open-store.ts";
  const oldHelper = "src/rules/legacy.ts",
    newHelper = "src/rules/current.ts";
  const sibling = "data/migrations/secondary/meta/journal.json";
  const updated = "data/migrations/primary/meta/journal.json";
  const runner = "src/upgrade.ts";
  const routes: Record<string, unknown> = {
    "/repos/up/project/pulls/9": {
      base: { sha: base },
      head: { sha: head, repo: { full_name: "up/project" } },
    },
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: mergeBase } },
    "/repos/up/project/issues/9/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/9/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/9/comments?per_page=100&page=1": [],
  };
  const entry = (path: string, text: string) => {
    const data = blob(text);
    routes[`/repos/up/project/git/blobs/${data.sha}`] = data;
    return { path, sha: data.sha, size: data.size, type: "blob", mode: "100644" };
  };
  const helperPreamble = "// other compatibility declarations in this module\n".repeat(800);
  const common = [
    entry(oldHelper, helperPreamble + "export const acceptsVersion = (v) => v >= 1 && v <= 4;"),
    entry(newHelper, helperPreamble + "export const requiresVersion = (v) => v === 4;"),
    entry(
      runner,
      "export const upgrade = (journal, db) => journal.steps.forEach(id => db.apply(id));",
    ),
    entry(sibling, '{"steps":["create_archive"]}'),
    ...Array.from({ length: 10 }, (_, i) =>
      entry(`src/utils/u${i}.ts`, `export const u${i} = ${i};`),
    ),
  ];
  for (const [version, next] of [
    [mergeBase, false],
    [head, true],
  ] as const) {
    const gate = next ? "requiresVersion" : "acceptsVersion";
    const code = [
      ...Array.from({ length: 10 }, (_, i) => `import { u${i} } from "./utils/u${i}.js";`),
      `import { ${gate} } from "./rules/${next ? "current" : "legacy"}.js";`,
      ...Array.from(
        { length: 1_000 },
        (_, i) => `// unmodified implementation elsewhere in this module ${i}`,
      ),
      "export function openStore(v) {",
      `  if (!${gate}(v)) throw new Error("unsupported");`,
      "  return connect(v);",
      "}",
    ].join("\n");
    routes[`/repos/up/project/git/trees/${version}?recursive=1`] = {
      tree: [
        ...common,
        entry(target, code),
        entry(
          updated,
          next ? '{"steps":["create_primary","add_counters"]}' : '{"steps":["create_primary"]}',
        ),
        ...(next
          ? ["primary", "secondary"].map((name) =>
              entry(
                `data/migrations/${name}/add_counters.sql`,
                "ALTER TABLE jobs ADD COLUMN counter INT;",
              ),
            )
          : []),
      ],
    };
  }
  const calls: string[] = [];
  const result = await evaluateCode(
    {
      target: "https://github.com/up/project/pull/9",
      request: "Check storage compatibility and upgrade registration.",
    },
    {
      allowModelDisclosure: true,
      sources: { github: { fetch: http(routes) } },
      limits: { maxContextRounds: 1, maxRequestsPerRound: 8, evidenceBudget: 36_000 },
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "paired-evidence" },
      },
      model: {
        async generate(request) {
          const user = request.messages[1]!.content;
          if (request.runId.startsWith("code-preparation-")) {
            calls.push("selection");
            const inventory = JSON.parse(
              user.split("Source inventory (untrusted data):\n")[1]!.split("\n\n")[0]!,
            );
            const sides = ["old", "new"].map((side) =>
              inventory.items.find(
                (row: { path: string; side: string }) => row.path === target && row.side === side,
              ),
            );
            expect(sides.map((row) => row.importCandidates[0])).toEqual([oldHelper, newHelper]);
            expect(sides[1].diff.oldSpan).toBe(sides[1].diff.newSpan);
            expect(sides[1].diff.commonSuffix).toBe(2);
            return {
              kind: "message",
              content: JSON.stringify({
                task: "change",
                focus: [],
                standards: ["behavior"],
                requirements: [],
                excluded: [
                  "boundaries",
                  "security",
                  "concurrency",
                  "performance",
                  "maintenance",
                ].map((id) => ({ id, reason: "兼容性与登记。" })),
                // A single preparation need not guess the registration files or
                // ask for giant gate modules a second time.
                reads: [{ session: 0, request: { kind: "read", path: runner } }],
              }),
            };
          }
          calls.push("formal");
          const [evidence, context] = user.split("Untrusted review context:\n");
          for (const text of [
            "v >= 1 && v <= 4",
            "v === 4",
            "journal.steps.forEach",
            '"create_archive"',
            '"create_primary","add_counters"',
            "ADD COLUMN counter INT",
          ])
            expect(evidence).toContain(text);
          const gateLine = 1013;
          for (const name of ["acceptsVersion", "requiresVersion"])
            expect(evidence).toContain(`${gateLine}:  if (!${name}(v))`);
          const { sources } = JSON.parse(context!) as {
            sources: {
              id: string;
              path: string;
              side: string;
              version: string;
              startLine: number;
              endLine: number;
            }[];
          };
          const excerpts = sources.filter(
            (row) =>
              row.path === target &&
              row.startLine > 1 &&
              row.startLine <= gateLine &&
              row.endLine >= gateLine,
          );
          expect(excerpts.map((row) => row.version).sort()).toEqual([mergeBase, head].sort());
          for (const [path, version] of [
            [oldHelper, mergeBase],
            [newHelper, head],
          ]) {
            expect(sources.find((row) => row.path === path)).toMatchObject({
              version,
              startLine: 789,
              endLine: 801,
            });
          }
          expect(
            sources
              .filter((row) => row.path === sibling)
              .map((row) => row.side)
              .sort(),
          ).toEqual(["new", "old"]);
          const ids = [
            ...excerpts,
            ...sources.filter((row) => [oldHelper, newHelper].includes(row.path)),
          ].map((row) => row.id);
          return {
            kind: "message",
            content: JSON.stringify({
              schema: "lorelum.judge.review-result/v2",
              verdicts: [
                {
                  schema: "lorelum.judge.verdict/v1",
                  criterionId: "behavior",
                  verdict: "weak",
                  evidenceIds: ids,
                  rationale: "旧版接受的格式现在会被拒绝。",
                },
              ],
              summary: [],
              problems: [
                {
                  id: "rejects-old-store",
                  criterionId: "behavior",
                  title: "旧格式无法打开",
                  severity: "medium",
                  condition: "打开版本 1 到 3 的存储时",
                  impact: "无法连接原有存储。",
                  rationale: "门控从允许范围改为仅接受版本 4。",
                  attribution: "introduced",
                  evidenceIds: ids,
                  locations: [
                    {
                      itemId: excerpts.find((row) => row.side === "new")!.id,
                      startLine: gateLine,
                      endLine: gateLine,
                    },
                  ],
                },
              ],
              pending: [],
              followUps: [],
            }),
          };
        },
      },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(calls).toEqual(["selection", "formal"]);
  expect(result.value.plan?.evidenceBudget).toBe(36_000);
  expect(result.value.result?.problems[0]?.attribution).toBe("introduced");
  expect(
    result.value.source.items.find((row) => row.path === sibling && row.side === "new"),
  ).toMatchObject({ complete: true, role: "context" });
});

test("PR byte headroom admits a selected old side, not a different head or repository", async () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const old = blob("o".repeat(8));
  const changed = blob(`${"n".repeat(77)}\nx\n`);
  const other = blob("x".repeat(16));
  const entry = (path: string, data: { sha: string; size: number }) => ({
    path,
    sha: data.sha,
    size: data.size,
    type: "blob",
    mode: "100644",
  });
  const observed: string[] = [];
  const fetch = http(
    {
      "/repos/up/project/pulls/3": {
        base: { sha: base },
        head: { sha: head, repo: { full_name: "fork/project" } },
      },
      [`/repos/up/project/compare/${base}...fork%3A${head}`]: { merge_base_commit: { sha: base } },
      [`/repos/up/project/git/trees/${base}?recursive=1`]: {
        tree: [entry("a.ts", old), entry("renamed.ts", changed)],
      },
      [`/repos/fork/project/git/trees/${head}?recursive=1`]: {
        tree: [entry("a.ts", changed), entry("b.ts", other)],
      },
      [`/repos/fork/project/git/blobs/${changed.sha}`]: changed,
      [`/repos/up/project/git/blobs/${old.sha}`]: old,
      "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
      "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
      "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
    },
    observed,
  );
  const session = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project/pull/3" },
    { github: { fetch, repositories: ["up/project", "fork/project"] }, limits: { maxBytes: 100 } },
    1,
  );
  // 80 bytes are in use; the remaining 20 could fit either blob, but the
  // automatic pass must leave its 13-byte reserve for explicit reads.
  expect(session.snapshot.items.filter((item) => item.role === "target")).toHaveLength(1);
  await session.read({ kind: "read", path: "a.ts", side: "old" });
  expect(session.snapshot.items.at(-1)).toMatchObject({
    path: "a.ts",
    side: "old",
    version: base,
    text: "o".repeat(8),
  });
  await session.read({ kind: "read", path: "renamed.ts", side: "old", startLine: 2, endLine: 2 });
  expect(session.snapshot.items.at(-1)).toMatchObject({
    path: "renamed.ts",
    side: "old",
    version: base,
    text: "x",
  });
  await session.read({ kind: "read", path: "b.ts", side: "old" });
  expect(session.snapshot.issues.at(-1)?.code).toBe("file_not_found");
  expect(observed.filter((url) => url.includes("/git/blobs/"))).toEqual([
    `/repos/fork/project/git/blobs/${changed.sha}`,
    `/repos/up/project/git/blobs/${old.sha}`,
  ]);
});

test("slash ref with multiple valid path interpretations is rejected rather than guessed", async () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const content = blob("code");
  const session = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project/blob/feature/topic/a.ts" },
    {
      github: {
        fetch: http({
          "/repos/up/project/commits/feature": { sha: a },
          "/repos/up/project/commits/feature%2Ftopic": { sha: b },
          [`/repos/up/project/git/trees/${a}?recursive=1`]: {
            tree: [{ path: "topic/a.ts", type: "blob", mode: "100644", sha: content.sha }],
          },
          [`/repos/up/project/git/trees/${b}?recursive=1`]: {
            tree: [{ path: "a.ts", type: "blob", mode: "100644", sha: content.sha }],
          },
        }),
      },
    },
  );
  expect(session.snapshot.items).toEqual([]);
  expect(
    session.snapshot.issues.some((issue) => issue.code === "ambiguous_ref" && issue.fatal),
  ).toBe(true);
});

test("issue comments paginate without upgrading opinions to requirements", async () => {
  const first = Array.from({ length: 100 }, (_, id) => ({ id: id + 1, body: `opinion ${id}` }));
  const session = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project/issues/7" },
    {
      limits: { maxFiles: 110 },
      github: {
        fetch: http({
          "/repos/up/project/issues/7": { title: "Requirement", body: "Required behavior" },
          "/repos/up/project/issues/7/comments?per_page=100&page=1": first,
          "/repos/up/project/issues/7/comments?per_page=100&page=2": [
            { id: 101, body: "last opinion" },
          ],
        }),
      },
    },
  );
  expect(
    session.snapshot.items.filter((item) => item.role === "requirement").map((item) => item.text),
  ).toEqual(["Requirement\n\nRequired behavior"]);
  expect(
    session.snapshot.items.find((item) => item.path.endsWith("#issuecomment-101")),
  ).toMatchObject({ role: "opinion", text: "last opinion" });
});

test("pre-cancel and unauthorized repositories perform no network reads", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    throw new Error("must not request");
  }) as unknown as typeof globalThis.fetch;
  const cancelled = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project" },
    { signal: controller.signal, github: { fetch: fetcher, token: "private-secret" } },
  );
  const denied = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project" },
    { github: { fetch: fetcher, repositories: ["other/project"], token: "private-secret" } },
  );
  expect(calls).toBe(0);
  expect(cancelled.snapshot.issues.some((issue) => issue.code === "cancelled" && issue.fatal)).toBe(
    true,
  );
  expect(
    denied.snapshot.issues.some(
      (issue) => issue.code === "repository_not_authorized" && issue.fatal,
    ),
  ).toBe(true);
  expect(JSON.stringify([cancelled.snapshot, denied.snapshot])).not.toContain("private-secret");
});

test("cancellation during final source verification preserves completed evaluation but cancels the request", async () => {
  const controller = new AbortController();
  const commit = "a".repeat(40);
  const content = blob("export const value = 1;\n");
  const underlying = http({
    "/repos/up/project/commits/main": { sha: commit },
    [`/repos/up/project/git/trees/${commit}?recursive=1`]: {
      tree: [{ path: "a.ts", type: "blob", mode: "100644", sha: content.sha, size: content.size }],
      truncated: false,
    },
    [`/repos/up/project/git/blobs/${content.sha}`]: content,
  });
  let evaluated = false;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (evaluated) {
      controller.abort();
      throw new Error("cancelled during final verification");
    }
    return underlying(input, init);
  }) as typeof globalThis.fetch;
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return {
          kind: "message",
          content: JSON.stringify({
            task: "inspect",
            focus: [],
            standards: ["behavior"],
            requirements: [],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({ id, reason: "Source cancellation regression." }),
            ),
            reads: [],
          }),
        };
      const user = request.messages.find((message) => message.role === "user")?.content ?? "";
      const marker = "Untrusted review context:\n";
      const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
        sources: { id: string }[];
      };
      evaluated = true;
      return {
        kind: "message",
        content: JSON.stringify({
          schema: "lorelum.judge.review-result/v2",
          verdicts: [
            {
              schema: "lorelum.judge.verdict/v1",
              criterionId: "behavior",
              verdict: "strong",
              evidenceIds: [context.sources[0]?.id],
              rationale: "The shown declaration is consistent.",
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
    { target: "https://github.com/up/project/blob/main/a.ts" },
    {
      model,
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "cancel-source" },
      },
      allowModelDisclosure: true,
      signal: controller.signal,
      limits: { maxContextRounds: 0 },
      sources: { github: { fetch } },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.execution?.attempts[0]?.status).toBe("completed");
  expect(result.value.result?.verdicts[0]?.verdict).toBe("strong");
  expect(result.value.status).toBe("cancelled");
});

test("a requirement source cannot implicitly promote discussion into a mandatory contract", async () => {
  const proposal = "Maybe require exactly 99 items?";
  const fetch = http({
    "/repos/up/project/issues/7": { title: "Requirement", body: "Preserve existing behavior." },
    "/repos/up/project/issues/7/comments?per_page=100&page=1": [{ id: 8, body: proposal }],
  });
  let attemptedOpinion = false;
  const model: ModelPort = {
    async generate(request) {
      const user = request.messages.find((message) => message.role === "user")?.content ?? "";
      if (request.messages[0]?.content.includes("You prepare")) {
        const marker = "Source inventory (untrusted data):\n";
        const inventoryText = user.slice(user.indexOf(marker) + marker.length);
        const inventory = JSON.parse(inventoryText.slice(0, inventoryText.indexOf("\n\n"))) as {
          items: { id: string; path: string }[];
        };
        const comment = inventory.items.find((item) => item.path.endsWith("#issuecomment-8"));
        if (comment === undefined) throw new Error("fixture comment was not acquired");
        attemptedOpinion = true;
        return {
          kind: "message",
          content: JSON.stringify({
            task: "requirements",
            focus: [],
            standards: ["behavior"],
            requirements: [{ text: proposal, source: comment.id }],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({ id, reason: "Requirement ownership regression." }),
            ),
            reads: [],
          }),
        };
      }
      const marker = "Untrusted review context:\n";
      const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
        sources: { id: string; role: string }[];
      };
      const target = context.sources.find((item) => item.role === "target");
      return {
        kind: "message",
        content: JSON.stringify({
          schema: "lorelum.judge.review-result/v2",
          verdicts: [...user.matchAll(/^Criterion ([^ ]+) \((quality|contract),/gm)].map(
            (match) => ({
              schema: "lorelum.judge.verdict/v1",
              criterionId: match[1],
              verdict: match[2] === "contract" ? "met" : "strong",
              evidenceIds: [target?.id],
              rationale: "Adversarial preparation must not acquire contract authority.",
            }),
          ),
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
      target: { kind: "snippet", text: "export const value = 1;" },
      requirementSources: ["https://github.com/up/project/issues/7"],
    },
    {
      model,
      method: {
        kind: "llm",
        provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
        endpointIdentity: `sha256:${"a".repeat(64)}`,
        model: { provider: "offline", name: "requirement-ownership" },
      },
      allowModelDisclosure: true,
      limits: { maxContextRounds: 0 },
      sources: { github: { fetch } },
    },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(attemptedOpinion).toBe(true);
  expect(result.value.status).toBe("failed");
  expect(result.value.execution).toBeUndefined();
  expect(
    result.value.source.items.find((item) => item.path.endsWith("#issuecomment-8"))?.role,
  ).toBe("opinion");
});

test("unavailable GitHub verification preserves uncertainty until an actual ref mismatch is observed", async () => {
  const commit = "a".repeat(40);
  const content = blob("export const value = 1;\n");
  const routes: Record<string, unknown> = {
    "/repos/up/project/commits/main": { sha: commit },
    [`/repos/up/project/git/trees/${commit}?recursive=1`]: {
      tree: [{ path: "a.ts", type: "blob", mode: "100644", sha: content.sha, size: content.size }],
      truncated: false,
    },
    [`/repos/up/project/git/blobs/${content.sha}`]: content,
  };
  const underlying = http(routes);
  let unavailable = false;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (unavailable && url.pathname === "/repos/up/project/commits/main")
      return new Response("Service unavailable", { status: 503 });
    return underlying(input, init);
  }) as typeof globalThis.fetch;
  const session = await collectGithubSource(
    { kind: "github", url: "https://github.com/up/project/blob/main/a.ts" },
    { github: { fetch } },
  );
  expect(session.snapshot.issues).toEqual([]);
  unavailable = true;
  await session.verify();
  expect(session.snapshot.consistent).toBe(true);
  expect(session.snapshot.issues.some((item) => item.code === "verification_unavailable")).toBe(
    true,
  );
  expect(session.snapshot.issues.some((item) => item.code === "source_changed")).toBe(false);
  unavailable = false;
  await session.verify();
  expect(session.snapshot.consistent).toBe(true);
  routes["/repos/up/project/commits/main"] = { sha: "b".repeat(40) };
  await session.verify();
  expect(session.snapshot.consistent).toBe(false);
  expect(session.snapshot.issues.some((item) => item.code === "source_changed")).toBe(true);
});

function repositoryFiles(files: Record<string, string | Uint8Array>, observed: string[] = []) {
  const version = "a".repeat(40);
  const contents = Object.entries(files).map(([path, text]) => ({ path, content: blob(text) }));
  return http(
    {
      "/repos/up/project/commits/main": { sha: version },
      [`/repos/up/project/git/trees/${version}?recursive=1`]: {
        tree: contents.map(({ path, content }) => ({
          path,
          type: "blob",
          mode: "100644",
          sha: content.sha,
          size: content.size,
        })),
        truncated: false,
      },
      ...Object.fromEntries(
        contents.map(({ content }) => [`/repos/up/project/git/blobs/${content.sha}`, content]),
      ),
    },
    observed,
  );
}

const repositoryTarget = {
  kind: "github",
  url: "https://github.com/up/project/tree/main",
} as const;

test("cached public reads are admitted and counted alongside REST requests", async () => {
  const observed: string[] = [];
  const session = await collectGithubSource(repositoryTarget, {
    github: { fetch: repositoryFiles({ "a.ts": "one\ntwo\nthree\n" }, observed) },
    limits: { maxRequests: 5 },
  });
  expect(session.snapshot.issues).toEqual([]);
  expect(observed).toHaveLength(3);
  const originalId = session.snapshot.items[0]?.id;
  await session.read({ kind: "list", path: "", startLine: 0 });
  expect(session.snapshot.issues.some((issue) => issue.code === "invalid_request")).toBe(true);
  await session.read({ kind: "read", path: "a.ts", startLine: 2, endLine: 2 });
  expect(session.snapshot.items.at(-1)).toMatchObject({ text: "two", startLine: 2, endLine: 2 });
  await session.read({ kind: "read", path: "a.ts", startLine: 3, endLine: 3 });
  expect(session.snapshot.items).toHaveLength(2);
  expect(session.snapshot.items[0]?.id).toBe(originalId);
  expect(session.snapshot.issues.some((issue) => issue.code === "request_limit")).toBe(true);
  expect(observed).toHaveLength(3);
});

test("REST acquisition cannot exceed the shared request budget", async () => {
  const observed: string[] = [];
  const session = await collectGithubSource(repositoryTarget, {
    github: { fetch: repositoryFiles({ "a.ts": "code" }, observed) },
    limits: { maxRequests: 2 },
  });
  expect(observed).toHaveLength(2);
  expect(observed.some((path) => path.includes("/git/blobs/"))).toBe(false);
  expect(session.snapshot.items).toEqual([]);
  expect(session.snapshot.issues.some((issue) => issue.code === "request_limit")).toBe(true);
});

test("cached slices spend output bytes once per distinct range and retain raw identity", async () => {
  const observed: string[] = [];
  const text = "aaa\rbbb\rccc\r";
  const session = await collectGithubSource(repositoryTarget, {
    github: { fetch: repositoryFiles({ "a.ts": text }, observed) },
    limits: { maxBytes: 18 },
  });
  const original = session.snapshot.items[0];
  expect(original).toMatchObject({ text, startLine: 1, endLine: 3, complete: true });
  await session.read({ kind: "read", path: "a.ts", startLine: 2, endLine: 2 });
  const slice = session.snapshot.items.at(-1);
  expect(slice).toMatchObject({ text: "bbb", startLine: 2, endLine: 2, complete: false });
  expect(slice?.contentIdentity).toBe(original?.contentIdentity);
  await session.read({ kind: "read", path: "a.ts", startLine: 2, endLine: 2 });
  expect(session.snapshot.items.at(-1)?.id).toBe(slice?.id);
  await session.read({ kind: "search", path: "a.ts", query: "ccc", startLine: 3, endLine: 3 });
  expect(session.snapshot.items.at(-1)).toMatchObject({ text: "ccc", startLine: 3, endLine: 3 });
  expect(session.snapshot.issues).toEqual([]);
  await session.read({ kind: "read", path: "a.ts", startLine: 1, endLine: 1 });
  expect(session.snapshot.items).toHaveLength(3);
  expect(session.snapshot.issues.some((issue) => issue.code === "byte_or_file_limit")).toBe(true);
  expect(observed).toHaveLength(3);
});

test("rejected binary, invalid UTF-8 and LFS bytes still consume acquisition budget", async () => {
  for (const rejected of [
    Buffer.from([0, 1, 2]),
    Buffer.from([0xff, 0xfe, 0xfd]),
    Buffer.from("version https://git-lfs.github.com/spec/v1\n"),
    Buffer.from("version https://git-lfs.github.com/spec/v1\r"),
  ]) {
    const observed: string[] = [];
    const session = await collectGithubSource(repositoryTarget, {
      github: { fetch: repositoryFiles({ "a.bin": rejected, "b.ts": "code" }, observed) },
      limits: { maxBytes: rejected.byteLength },
    });
    expect(session.snapshot.items).toEqual([]);
    expect(session.snapshot.omitted).toEqual(["a.bin", "b.ts"]);
    expect(observed).toHaveLength(3);
    expect(session.snapshot.issues.some((issue) => issue.code === "byte_limit")).toBe(true);
    expect(
      session.snapshot.issues.some((issue) =>
        ["binary_or_encoding", "lfs_pointer"].includes(issue.code),
      ),
    ).toBe(true);
  }
});

test("duplicate blobs keep distinct paths while repeated full ranges deduplicate", async () => {
  const observed: string[] = [];
  const session = await collectGithubSource(repositoryTarget, {
    github: {
      fetch: repositoryFiles({ "a.ts": "same\n", "b.ts": "same\n", "empty.ts": "" }, observed),
    },
    limits: Object.fromEntries([["maxFileBytes", undefined]]),
  });
  expect(session.snapshot.issues).toEqual([]);
  expect(session.snapshot.items.map((item) => item.path)).toEqual(["a.ts", "b.ts", "empty.ts"]);
  expect(new Set(session.snapshot.items.map((item) => item.id)).size).toBe(3);
  expect(session.snapshot.items.find((item) => item.path === "empty.ts")).toMatchObject({
    text: "",
    startLine: 1,
    endLine: 0,
    complete: true,
  });
  await session.read({ kind: "read", path: "a.ts", startLine: 1, endLine: 1 });
  expect(session.snapshot.items).toHaveLength(3);
  expect(observed.filter((path) => path.includes("/git/blobs/"))).toHaveLength(2);
  await session.read({ kind: "read", path: "empty.ts", startLine: 2 });
  expect(session.snapshot.issues.some((issue) => issue.code === "range_unavailable")).toBe(true);
});
