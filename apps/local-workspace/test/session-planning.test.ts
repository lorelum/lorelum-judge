import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { validateWorkflowSessionEvent } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import type { ActionResult } from "../src/workspace-contract.js";
import {
  approvalFor,
  call,
  createPlan,
  planRef,
  required,
  sources,
  task,
} from "./session-fixtures.js";

test("requires a request-bound decision and explicit plan confirmation", async () => {
  const session = new SessionRouter();
  const state = await createPlan(session);
  expect(state.plan?.status).toBe("draft");
  expect(state.plan?.eligible).toBe(false);
  const identity = state.plan!.identity;
  const revision = state.plan!.revision;
  expect((await call(session, "planning.confirm", { identity, revision: revision + 1 })).ok).toBe(
    false,
  );
  const confirmed = await call(session, "planning.confirm", { identity, revision });
  expect(confirmed.state.plan?.eligible).toBe(true);
  expect(confirmed.state.execution.status).toBe("idle");
  expect((await call(session, "planning.reject", { identity, revision: revision + 1 })).ok).toBe(
    false,
  );
  const rejected = await call(session, "planning.reject", { identity, revision });
  expect(rejected.state.plan?.status).toBe("revoked");
});

test("dismissing an unsent preview preserves the confirmed plan and checks the displayed identity", async () => {
  const session = new SessionRouter();
  const { plan } = await createPlan(session);
  const confirmed = await call(session, "planning.confirm", {
    identity: plan!.identity,
    revision: plan!.revision,
  });
  expect(confirmed.state.plan?.eligible).toBe(true);
  const expected = planRef(plan!);
  const first = await call(session, "planning.preview", {
    ...expected,
    instructions: "First revision",
  });
  const second = await call(session, "planning.preview", {
    ...expected,
    instructions: "Second revision",
  });
  const identity = second.state.disclosure!.identity;
  const approval = approvalFor(identity);
  const stale = await call(session, "planning.dismissPreview", {
    identity: first.state.disclosure!.identity,
  });
  expect(stale.ok).toBe(false);
  expect(stale.state.disclosure).toEqual(second.state.disclosure);
  expect((await call(session, "planning.authorize", approval)).ok).toBe(true);

  const dismissed = await call(session, "planning.dismissPreview", { identity });
  expect(dismissed.ok).toBe(true);
  expect(dismissed.state.disclosure).toBeNull();
  expect(dismissed.state.plan).toEqual(confirmed.state.plan);
  expect((await call(session, "planning.authorize", approval)).ok).toBe(false);
  expect((await call(session, "planning.generate", approval)).ok).toBe(false);
});

test("a dismissed or invalid proposal can be retried; resolving one displayed conflict carries the other", async () => {
  let calls = 0;
  const sent: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json();
      const content = body.messages[1].content;
      sent.push(content);
      const input = JSON.parse(content);
      const conflicts = ["choice", "scope"].map((id) => ({
        id,
        description: id,
        sourceIds: ["request"],
      }));
      const item = { id: "note", description: "Update the note", acceptanceIds: ["note"] };
      const proposal = {
        schema: "workflow-plan/v1",
        id: input.id,
        revision: input.revision,
        sources: input.sources,
        task: {
          ...task,
          acceptance: [{ id: "note", text: task.text, source: { origin: "user", ref: "request" } }],
        },
        goal: task.text,
        scope: ["note.txt"],
        steps: [item],
        checks: [{ ...item, id: "verify" }],
        nonGoals: [],
        missing: [],
        conflicts: input.revision === 1 ? conflicts : [],
      };
      return Response.json({
        choices: [{ message: { content: ++calls === 1 ? "invalid" : JSON.stringify(proposal) } }],
      });
    },
  });
  const session = new SessionRouter();
  const generate = async (preview: ActionResult) => {
    expect(preview.ok).toBe(true);
    const payload = approvalFor(preview.state.disclosure!.identity);
    expect((await call(session, "planning.authorize", payload)).ok).toBe(true);
    return call(session, "planning.generate", payload);
  };
  try {
    await call(session, "model.configure", {
      endpoint: `${server.url}v1`,
      model: "planner",
      apiKey: "",
    });
    const created = await call(session, "planning.create", {
      id: "plan",
      inputs: { task, sources },
    });
    const expected = {
      identity: required(created.state.planningSessionIdentity, "planning session identity"),
    };
    const first = await call(session, "planning.preview", expected);
    const stop = session.subscribe((event) => {
      const state = session.snapshot();
      if (validateWorkflowSessionEvent(event).ok && state.planningRunning)
        void call(session, "planning.stop", { identity: state.activeRuns.planning!.identity });
    });
    expect((await generate(first)).ok).toBe(false);
    stop();
    expect(calls).toBe(0);
    const invalid = await generate(await call(session, "planning.preview", expected));
    expect(invalid.ok).toBe(false);
    expect(invalid.state).toMatchObject({ planningRunning: false, disclosure: null });
    const draft = await generate(await call(session, "planning.preview", expected));
    expect(draft.ok).toBe(true);
    const plan = draft.state.plan!;
    expect(
      (
        await call(session, "planning.confirm", {
          identity: plan.identity,
          revision: plan.revision,
        })
      ).ok,
    ).toBe(false);
    const resolution = {
      planId: "plan",
      revision: plan.revision,
      planIdentity: plan.identity,
      conflictIds: ["choice"],
    };
    expect(
      (
        await call(session, "planning.preview", {
          ...planRef(plan),
          instructions: "Use choice A",
          resolution: { ...resolution, revision: 99 },
        })
      ).ok,
    ).toBe(false);
    const revised = await generate(
      await call(session, "planning.preview", {
        ...planRef(plan),
        instructions: "Use choice A",
        resolution,
      }),
    );
    expect(revised.ok).toBe(true);
    expect(revised.state.plan).toMatchObject({
      plan: { conflicts: [{ id: "scope" }] },
      eligible: false,
      resolvedBy: { action: "resolve", conflictIds: ["choice"], planIdentity: plan.identity },
    });
    expect(JSON.parse(sent.at(-1)!)).toMatchObject({
      resolution: { planIdentity: plan.identity, conflictIds: ["choice"] },
    });
    expect(sent.at(-1)).not.toContain("hostDecisionRef");
    expect(calls).toBe(3);
  } finally {
    await session.close();
    server.stop(true);
  }
});

test("planning from a pull request binds the actual verified source without sending it to the model", async () => {
  const originalFetch = globalThis.fetch;
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const merge = "c".repeat(40);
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
  const pull = {
    title: "Change",
    body: "",
    base: { sha: base, repo: { full_name: "up/project" } },
    head: { sha: head, repo: { full_name: "up/project" } },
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
  let requests = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== "https://api.github.com") {
      requests++;
      throw new Error("Unexpected model request");
    }
    const route = routes[url.pathname + url.search];
    return Response.json(route ?? { message: "not found" }, {
      status: route === undefined ? 404 : 200,
    });
  }) as typeof globalThis.fetch;
  const session = new SessionRouter({
    configuredModel: { endpoint: "http://127.0.0.1:1/v1", config: { model: "test" } },
  });
  try {
    await call(session, "model.configured", {});
    const created = await call(session, "planning.fromPullRequest", {
      id: "pull-plan",
      text: "请根据 PR 制定计划",
      url: "https://github.com/up/project/pull/3",
    });
    expect(created.ok).toBe(true);
    const preview = await call(session, "planning.preview", {
      identity: required(created.state.planningSessionIdentity, "planning session identity"),
    });
    const source = preview.state.disclosure?.request.sources.find(
      (item) => item.id === "pull-request",
    );
    expect(source?.locator).toBe("https://github.com/up/project/pull/3");
    expect(source?.version).toMatch(/^sha256:/);
    expect(source?.content).toContain("export const value = 1;");
    expect(source?.content).toContain("export const value = 0;");
    expect(preview.state.disclosure?.request.sources.some((item) => item.id === "evaluation")).toBe(
      false,
    );
    expect(preview.state.disclosure?.authorized).toBe(false);
    expect(requests).toBe(0);
    delete routes["/repos/up/project/pulls/3"];
    const failed = await call(session, "planning.fromPullRequest", {
      id: "failed",
      text: "另一个计划",
      url: "https://github.com/up/project/pull/3",
    });
    expect(failed.ok).toBe(false);
    expect(failed.state.disclosure).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
