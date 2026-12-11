import { expect, test } from "bun:test";
import { codeEvaluationReportIdentity } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import { decodeWorkspaceCommand } from "../src/workspace-actions.js";
import { call, nextState, pullRequestRoutes, selectedModel } from "./session-fixtures.js";

test("PR metadata diagnostics separate a TLS failure from an unreadable HTTP response", async () => {
  const originalFetch = globalThis.fetch;
  const session = new SessionRouter({
    githubToken: "private-test-token",
    configuredModel: { endpoint: "http://127.0.0.1:1/v1", config: { model: "test" } },
  });
  const inspect = () =>
    call(session, "planning.fromPullRequest", {
      id: "pr-metadata",
      text: "Review",
      url: "https://github.com/up/project/pull/3",
    });
  try {
    await call(session, "model.configured", {});
    globalThis.fetch = Object.assign(
      async () => {
        throw Object.assign(new Error("private connection detail"), {
          code: "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR",
        });
      },
      { preconnect: originalFetch.preconnect },
    );
    const tls = await inspect();
    expect(tls.error?.message).toContain("TLS 握手失败");
    expect(tls.error?.message).not.toContain("private connection detail");
    globalThis.fetch = Object.assign(async () => new Response("broken json"), {
      preconnect: originalFetch.preconnect,
    });
    expect((await inspect()).error?.message).toContain("HTTP 200");
  } finally {
    globalThis.fetch = originalFetch;
    await session.close();
  }
});

test("a normal PR paste uses only matching public source, the new request and the current recipient", async () => {
  const originalFetch = globalThis.fetch;
  const routes = pullRequestRoutes();
  const pull = routes["/repos/up/project/pulls/3"] as { head: { sha: string } };
  const head = pull.head.sha;
  const url = "https://github.com/up/project/pull/3";
  let github: "live" | "tls" | "denied" | "abort" | "changed" = "live";
  let answer = "Old assessed paragraph";
  let preparationFails = false;
  const modelCalls: { recipient: string; body: string }[] = [];
  globalThis.fetch = Object.assign(
    async (input: URL | string | Request, init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.host === "api.github.com") {
        if (github === "tls")
          throw Object.assign(new TypeError("TLS failure"), { code: "CERT_HAS_EXPIRED" });
        if (github === "abort") throw new DOMException("stopped", "AbortError");
        if (github === "denied") return new Response(null, { status: 404 });
        if (github === "changed" && target.pathname === "/repos/up/project/pulls/3")
          return Response.json({ ...pull, head: { ...pull.head, sha: "d".repeat(40) } });
        const row = routes[target.pathname + target.search];
        return row === undefined ? new Response(null, { status: 404 }) : Response.json(row);
      }
      const body = String(init?.body);
      modelCalls.push({ recipient: target.origin, body });
      const { messages } = JSON.parse(body) as { messages: { content: string }[] };
      let result: unknown;
      if (messages[0]?.content.includes("You prepare")) {
        if (preparationFails) return new Response(null, { status: 403 });
        const inventory = JSON.parse(
          messages[1]!.content.split("Source inventory (untrusted data):\n")[1]!.split("\n\n")[0]!,
        ) as { items: { path: string; side: string; baselineId?: string }[] };
        const headItem = inventory.items.find((row) => row.path === "a.ts" && row.side === "new");
        result = {
          task: "inspect",
          focus: [],
          standards: ["behavior"],
          requirements: [],
          reads: [],
          prioritize: [headItem?.baselineId],
          excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
            (id) => ({ id, reason: "Only behavior requested" }),
          ),
        };
      } else {
        const marker = "Untrusted review context:\n";
        const user = messages[1]!.content;
        const shown = user.slice(0, user.lastIndexOf(marker));
        const oldLine = shown.indexOf("1:export const value = 0;");
        expect(oldLine).toBeGreaterThanOrEqual(0);
        expect(oldLine).toBeLessThan(shown.indexOf("1:export const value = 1;"));
        const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
          sources: { id: string; role: string; side: string }[];
        };
        const id = context.sources.find(
          ({ role, side }) => role === "target" && side === "new",
        )!.id;
        result = {
          schema: "lorelum.judge.review-result/v2",
          verdicts: [
            {
              schema: "lorelum.judge.verdict/v1",
              criterionId: "behavior",
              verdict: "strong",
              evidenceIds: [id],
              rationale: "The export is a constant.",
            },
          ],
          summary: [
            { text: answer, criterionIds: ["behavior"], problemIds: [], evidenceIds: [id] },
          ],
          problems: [],
          pending: [],
          followUps: [],
        };
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    },
    { preconnect: originalFetch.preconnect },
  );
  const newSession = (recipient: string) =>
    new SessionRouter({
      configuredModel: {
        endpoint: `https://${recipient}.example/v1`,
        config: { model: recipient },
      },
      ...(recipient === "current"
        ? {
            writeReviewTrace() {
              throw new Error("read-only journal");
            },
          }
        : {}),
    });
  const live = newSession("original");
  const fresh = newSession("current");
  const failed = newSession("failed");
  const paste = async (router: SessionRouter, request: string, target = url) => {
    const started = await call(router, "evaluation.start", {
      target,
      request,
      selectionId: selectedModel(router.snapshot()).selectionId,
    });
    expect(started.ok).toBe(true);
    return nextState(router, (state) => state.evaluation?.status !== "running");
  };
  try {
    await call(live, "model.configured", {});
    const original = await paste(live, "OLD PRIVATE REQUEST");
    const report = original.reviewTurns.at(-1)!.evaluation!.report!;
    expect(report.result?.summary[0]?.text).toBe(answer);
    expect(original.reviewTurns.at(-1)!.evaluation?.changeCoverage).toEqual({
      total: 1,
      acquired: 1,
      visible: 1,
    });
    expect(original.reviewTurns.at(-1)!.evaluation).toMatchObject({ bodyFormat: "action-brief" });
    const identity = codeEvaluationReportIdentity(report);
    if (!identity.ok) throw new Error("Invalid test report");
    const seed = { report, reportIdentity: identity.identity };
    expect(() => fresh.seedPublicPullSource({ report, reportIdentity: "wrong" })).toThrow();
    fresh.seedPublicPullSource(seed);
    expect(fresh.snapshot().reviewTurns).toEqual([]);
    expect(fresh.snapshot().evaluation).toBeNull();
    expect(decodeWorkspaceCommand("evaluation.seedPublicPullSource", seed)).toBeNull();
    await call(fresh, "model.configured", {});
    github = "tls";
    modelCalls.length = 0;
    expect(
      (
        await call(fresh, "evaluation.start", {
          target: url,
          selectionId: selectedModel(original).selectionId,
        })
      ).ok,
    ).toBe(false);
    expect(
      (await paste(fresh, "unrelated", url.replace("pull/3", "pull/4"))).reviewTurns.at(-1)!
        .evaluation!.report,
    ).toBeNull();
    expect(modelCalls).toEqual([]);
    answer = "Freshly assessed paragraph";
    const next = await paste(fresh, "NEW REQUEST", "https://github.com/UP/Project/pull/3/");
    const turn = next.reviewTurns.at(-1)!;
    expect(turn.savedPullHead).toBe(head);
    expect(turn.progress.githubRequests).toBe(1);
    expect(turn.trace).toMatchObject({
      githubRequests: 1,
      modelRequests: 2,
      journalUnavailable: true,
      calls: [{ stage: "preparation" }, { stage: "formal" }],
    });
    expect(next.reviewTurns.at(-1)!.evaluation!.report?.request).toBe("NEW REQUEST");
    expect(next.reviewTurns.at(-1)!.evaluation!.report?.result?.summary[0]?.text).toBe(answer);
    expect(turn.evaluation).toMatchObject({ bodyFormat: "action-brief" });
    expect(next.reviewTurns.at(-1)!.evaluation!.report?.source.issues).toContainEqual(
      expect.objectContaining({
        code: "saved_pull_unverified",
        message: `基于已保存版本 ${head}，GitHub 当前版本未核验`,
      }),
    );
    expect(modelCalls).toHaveLength(2);
    expect(modelCalls.every(({ recipient }) => recipient === "https://current.example")).toBe(true);
    const sent = modelCalls.map(({ body }) => body).join("");
    expect(sent).toContain("NEW REQUEST");
    expect(sent).toContain("export const value = 1;");
    expect(sent).not.toContain("OLD PRIVATE REQUEST");
    expect(sent).not.toContain("Old assessed paragraph");
    github = "abort";
    expect((await paste(fresh, "abort")).reviewTurns.at(-1)!.evaluation!.report).toBeNull();
    github = "denied";
    expect((await paste(fresh, "not found")).reviewTurns.at(-1)!.evaluation!.report).toBeNull();
    github = "tls";
    expect(
      (await paste(fresh, "do not resurrect removed PR")).reviewTurns.at(-1)!.evaluation!.report,
    ).toBeNull();
    expect(modelCalls).toHaveLength(2);

    // Live metadata on another head must not fall back when collecting that head fails.
    github = "changed";
    const changed = await paste(live, "read changed PR");
    expect(changed.reviewTurns.at(-1)?.savedPullHead).toBeUndefined();
    expect(changed.reviewTurns.at(-1)!.evaluation!.report?.result).toBeUndefined();
    github = "tls";
    expect(
      (await paste(live, "do not revive superseded head")).reviewTurns.at(-1)!.evaluation!.report,
    ).toBeNull();

    // The model is not the source of trust: verified acquisition survives a failed preparation.
    github = "live";
    preparationFails = true;
    await call(failed, "model.configured", {});
    expect((await paste(failed, "Failed prior assessment")).evaluation!.status).toBe("failed");
    github = "tls";
    preparationFails = false;
    const recovered = await paste(failed, "Fresh assessment from acquired source");
    expect(recovered.reviewTurns.at(-1)?.savedPullHead).toBe(head);
    expect(recovered.reviewTurns.at(-1)!.evaluation!.report?.result?.summary[0]?.text).toBe(answer);
  } finally {
    await Promise.all([live.close(), fresh.close(), failed.close()]);
    globalThis.fetch = originalFetch;
  }
});
