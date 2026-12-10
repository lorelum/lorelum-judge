import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { SessionRouter } from "../src/session.js";
import type { ActiveRuns } from "../src/task-stop.js";

async function cancelDuringVerification(restart: boolean) {
  const originalFetch = globalThis.fetch;
  const base = "a".repeat(40),
    head = "b".repeat(40),
    merge = "c".repeat(40);
  const blob = (content: string) => {
    const bytes = Buffer.from(content);
    return {
      sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      size: bytes.length,
      encoding: "base64",
      content: bytes.toString("base64"),
    };
  };
  const old = blob("export const value = 0;\n");
  const current = blob("export const value = 1;\n");
  const githubToken = "fixture-github-credential";
  const pull = {
    title: "Change",
    body: "",
    base: { sha: base, repo: { full_name: "up/project", private: false } },
    head: { sha: head, repo: { full_name: "up/project", private: false } },
  };
  const tree = (item: typeof old) => ({
    tree: [{ path: "a.ts", type: "blob", mode: "100644", sha: item.sha, size: item.size }],
    truncated: false,
  });
  const routes: Record<string, unknown> = {
    "/repos/up/project/pulls/3": pull,
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: merge } },
    [`/repos/up/project/git/trees/${merge}?recursive=1`]: tree(old),
    [`/repos/up/project/git/trees/${head}?recursive=1`]: tree(current),
    [`/repos/up/project/git/blobs/${old.sha}`]: old,
    [`/repos/up/project/git/blobs/${current.sha}`]: current,
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
  };
  const verificationStarted = Promise.withResolvers<void>();
  const releaseVerification = Promise.withResolvers<void>();
  const releaseReplacement = Promise.withResolvers<void>();
  let evaluated = false;
  let suggestionRequests = 0;
  let verificationSignal: AbortSignal | null | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== "https://api.github.com") return originalFetch(input, init);
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${githubToken}`);
    expect(init?.redirect).toBe("error");
    const key = url.pathname + url.search;
    if (evaluated && key === "/repos/up/project/pulls/3") {
      verificationSignal = init?.signal;
      verificationStarted.resolve();
      await releaseVerification.promise;
    }
    if (!(key in routes)) throw new Error(`Unexpected GitHub route: ${key}`);
    return Response.json(routes[key]);
  }) as typeof globalThis.fetch;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBeNull();
      expect((await request.clone().text()).includes(githubToken)).toBe(false);
      const body = (await request.json()) as { messages: { role: string; content: string }[] };
      const user = body.messages.find((message) => message.role === "user")?.content ?? "";
      let response: unknown;
      if (body.messages[0]?.content.includes("You provide read-only code advice"))
        suggestionRequests++;
      if (body.messages[0]?.content.includes("You prepare")) {
        if (evaluated) await releaseReplacement.promise;
        response = {
          task: "inspect",
          focus: [],
          standards: ["behavior"],
          requirements: [],
          excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
            (id) => ({ id, reason: "Only visible behavior is examined." }),
          ),
          reads: [],
        };
      } else {
        const marker = "Untrusted review context:\n";
        const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
          sources: { id: string; role: string }[];
        };
        const item = context.sources.find((source) => source.role === "target");
        if (!item) throw new Error("Missing target");
        const criteria = [...user.matchAll(/^Criterion ([^ ]+) \((quality|contract),/gm)];
        response = {
          schema: "lorelum.judge.review-result/v2",
          verdicts: criteria.map((entry) => ({
            schema: "lorelum.judge.verdict/v1",
            criterionId: entry[1],
            verdict: "strong",
            evidenceIds: [item.id],
            rationale: "The declaration is visible.",
          })),
          summary: [],
          problems: [],
          pending: [],
          followUps: [],
        };
        evaluated = true;
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
    },
  });
  const session = new SessionRouter({
    githubToken,
    configuredModel: {
      endpoint: `http://127.0.0.1:${server.port}/v1`,
      config: { model: "review-model" },
    },
  });
  type State = {
    activeRuns: ActiveRuns;
    model: { selectionId: string };
    executionDisclosure: { identity: string } | null;
    suggestions: { status: string; issues: unknown };
    evaluation: {
      status: string;
      identity: string | null;
      report: {
        execution?: { attempts: { status: string }[] };
        result?: { verdicts: { verdict: string }[] };
      } | null;
      text: string | null;
    };
    reviewTurns: {
      id: string;
      evaluation: State["evaluation"] | null;
      suggestions: State["suggestions"] | null;
    }[];
  };
  const call = async (action: string, payload: unknown) =>
    (await session.dispatch(action, payload)) as { ok: boolean; state: State };
  const next = (predicate: (state: State) => boolean): Promise<State> => {
    const current = session.snapshot() as State;
    if (predicate(current)) return Promise.resolve(current);
    const { promise, resolve } = Promise.withResolvers<State>();
    const unsubscribe = session.subscribe(() => {
      const state = session.snapshot() as State;
      if (predicate(state)) {
        unsubscribe();
        resolve(state);
      }
    });
    return promise;
  };
  try {
    const selected = await call("model.configured", {});
    const started = await call("evaluation.start", {
      selectionId: selected.state.model.selectionId,
      turnId: "original",
      target: "https://github.com/up/project/pull/3",
      includeSuggestions: true,
    });
    expect(started.ok).toBe(true);
    expect(started.state.executionDisclosure).toBeNull();
    expect(JSON.stringify(started)).not.toContain(githubToken);
    await verificationStarted.promise;
    const originalRun = started.state.activeRuns.review!;
    expect(originalRun.requestId).toBe("original");
    const cancelled = await call("evaluation.cancel", { identity: originalRun.identity });
    expect(cancelled.state.evaluation.status).toBe("cancelled");
    expect(cancelled.state.suggestions.status).toBe("cancelled");
    expect(cancelled.state.suggestions.issues).toMatchObject([{ code: "evaluation_cancelled" }]);
    expect(verificationSignal?.aborted).toBe(true);
    if (restart) {
      const replacement = await call("evaluation.start", {
        selectionId: selected.state.model.selectionId,
        turnId: "replacement",
        target: { kind: "snippet", text: "export const second = 2;" },
      });
      expect(replacement.ok).toBe(true);
      expect(replacement.state.evaluation.status).toBe("running");
      expect(replacement.state.activeRuns.review?.requestId).toBe("replacement");
      for (const action of ["evaluation.cancel", "review.cancel"]) {
        const stale = await call(action, { identity: originalRun.identity });
        expect(stale.ok).toBe(false);
        expect(stale.state.activeRuns.review).toEqual(replacement.state.activeRuns.review);
      }
    }
    releaseVerification.resolve();
    const state = await next((value) => value.reviewTurns[0]?.evaluation?.report != null);
    const original = state.reviewTurns[0]!;
    expect(original.id).toBe("original");
    expect(original.evaluation?.status).toBe("cancelled");
    expect(original.evaluation?.identity).toBeNull();
    expect(original.evaluation?.report?.execution?.attempts[0]?.status).toBe("completed");
    expect(original.evaluation?.report?.result?.verdicts[0]?.verdict).toBe("strong");
    expect(original.evaluation?.text).toBeTruthy();
    expect(original.suggestions?.status).toBe("cancelled");
    if (restart) {
      expect(state.evaluation.status).toBe("running");
      expect(state.evaluation.report).toBeNull();
      expect(state.suggestions.status).toBe("idle");
      releaseReplacement.resolve();
      const finished = await next((value) => value.evaluation.status !== "running");
      expect(["completed", "partial"]).toContain(finished.evaluation.status);
      expect(finished.evaluation.identity).toBeTruthy();
      expect(finished.reviewTurns[1]?.id).toBe("replacement");
      expect(finished.reviewTurns[1]?.evaluation).toEqual(finished.evaluation);
      expect(finished.reviewTurns[0]).toEqual(original);
    } else {
      expect(original.evaluation).toEqual(state.evaluation);
      expect(original.suggestions).toEqual(state.suggestions);
    }
    expect(suggestionRequests).toBe(0);
    expect(state.executionDisclosure).toBeNull();
  } finally {
    releaseVerification.resolve();
    releaseReplacement.resolve();
    await session.close();
    globalThis.fetch = originalFetch;
    server.stop(true);
  }
}

test(
  "cancelling during final PR verification preserves completed evaluation facts",
  () => cancelDuringVerification(false),
  30000,
);

test(
  "a replacement evaluation leaves the cancelled turn's completed facts intact",
  () => cancelDuringVerification(true),
  30000,
);
