import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { evaluateCode } from "../src/index.js";
import { blob, http } from "./github-source.fixtures.js";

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
