import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { reviewDiagnostic } from "../src/review-diagnostic.js";
import { SessionRouter } from "../src/session.js";
import { call, nextState, pullRequestRoutes, selectedModel } from "./session-fixtures.js";

// Two blobs reused across many paths: a cheap acquisition must not be mistaken for
// a small formal input, nor 40 modified paths for just 40 new/old material slots.
test.each(["within-budget", "over-budget", "invalid-json", "invalid-selection"] as const)(
  "ordinary PR send distinguishes collection, formal projection, and rejected preparation: %s",
  async (scenario) => {
    const routes = pullRequestRoutes();
    const paths = Array.from({ length: 40 }, (_, i) => `src/module-${i}.ts`);
    const sides = ["old", "new"] as const;
    for (const side of sides) {
      const bytes = Buffer.from(
        `// ${"fixture ".repeat(scenario === "over-budget" ? 410 : 130)}\nexport const side = '${side}';\n`,
      );
      const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      const ref = (side === "old" ? "c" : "b").repeat(40);
      routes[`/repos/up/project/git/trees/${ref}?recursive=1`] = {
        tree: [
          ...paths.map((path) => ({ type: "blob", mode: "100644", path, sha, size: bytes.length })),
          ...(scenario === "invalid-selection" && side === "new"
            ? [
                {
                  type: "blob",
                  mode: "100644",
                  path: "src/oversized.ts",
                  sha: "e".repeat(40),
                  size: 100_000_000,
                },
              ]
            : []),
        ],
        truncated: false,
      };
      routes[`/repos/up/project/git/blobs/${sha}`] = {
        sha,
        size: bytes.length,
        encoding: "base64",
        content: bytes.toString("base64"),
      };
    }
    const original = globalThis.fetch;
    const session = new SessionRouter({
      configuredModel: {
        endpoint: "http://127.0.0.1:1/v1",
        config: { model: "deepseek-v4.1-flash" },
      },
    });
    let shown: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname === "api.github.com") {
          const row = routes[url.pathname + url.search];
          return row ? Response.json(row) : new Response(null, { status: 404 });
        }
        const { messages } = JSON.parse(String(init?.body));
        let result: unknown;
        if (messages[0].content.includes("You prepare")) {
          if (scenario === "invalid-json")
            return Response.json({ choices: [{ message: { content: "{ invalid fixture" } }] });
          result = {
            task: "inspect",
            standards: ["behavior"],
            requirements: [],
            focus: [],
            reads:
              scenario === "invalid-selection"
                ? [{ session: 99, request: { kind: "read", path: "must-not-be-fetched.ts" } }]
                : [],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({ id, reason: "Only check coverage." }),
            ),
          };
        } else {
          const [blocks, context] = messages[1].content.split("Untrusted review context:\n");
          const targets = (
            JSON.parse(context).sources as {
              id: string;
              path: string;
              side: string;
              role: string;
              complete: boolean;
            }[]
          ).filter((s) => s.role === "target");
          const content = new Map(
            [
              ...String(blocks).matchAll(/<evidence id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/evidence>/g),
            ].map((m) => [m[1], m[2]]),
          );
          shown = targets
            .filter(
              (s) =>
                s.complete && content.get(s.id)?.endsWith(`2:export const side = '${s.side}';`),
            )
            .map((s) => `${s.path}:${s.side}`);
          result = {
            schema: "lorelum.judge.review-result/v2",
            verdicts: [
              {
                schema: "lorelum.judge.verdict/v1",
                criterionId: "behavior",
                verdict: "adequate",
                evidenceIds: [targets[0]?.id],
                rationale: "The changed declaration is visible.",
              },
            ],
            summary: [],
            problems: [],
            pending: [],
            followUps: [],
          };
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
      },
      { preconnect: original.preconnect },
    );
    try {
      const selection = selectedModel((await call(session, "model.configured", {})).state);
      await call(session, "evaluation.start", {
        target: "https://github.com/up/project/pull/3",
        selectionId: selection.selectionId,
        request: "评价这个 PR：",
      });
      const turn = (
        await nextState(session, (s) => s.evaluation?.status !== "running")
      ).reviewTurns.at(-1)!;
      const evaluation = turn.evaluation!;
      if (scenario === "invalid-json" || scenario === "invalid-selection") {
        expect(evaluation.status).toBe("failed");
        expect(turn.trace?.calls.map(({ stage }) => stage)).toEqual(["preparation"]);
        const diagnostic = reviewDiagnostic("evaluation", evaluation, turn.trace);
        expect(diagnostic).toContain(
          scenario === "invalid-json" ? "有效的单个 JSON 对象" : "补读引用了无效的来源会话",
        );
        expect(diagnostic).toContain("未发出正式评价请求");
        if (scenario === "invalid-selection")
          expect(diagnostic).toContain("未取得 src/oversized.ts");
        expect(diagnostic).not.toMatch(/完整展示 0|must-not-be-fetched|invalid fixture/);
      } else {
        expect(evaluation.report?.result).toBeDefined();
        const covered = paths.filter((path) =>
          sides.every((side) => shown.includes(`${path}:${side}`)),
        );
        expect(evaluation.changeCoverage).toEqual({
          total: 40,
          acquired: 40,
          visible: covered.length,
        });
        if (scenario === "over-budget") {
          expect(covered.length).toBeGreaterThan(0);
          expect(covered.length).toBeLessThan(paths.length);
        } else expect(covered).toEqual(paths);
      }
    } finally {
      globalThis.fetch = original;
      await session.close();
    }
  },
);
