import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateWorkflowSessionEvent } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";

const task = {
  schema: "lorelum.judge.task-contract/v1",
  id: "task",
  taskClass: "code",
  text: "Update the note",
};
const inputs = {
  task,
  sources: [
    {
      id: "request",
      kind: "user",
      locator: "user",
      version: "1",
      content: task.text,
      status: "available",
    },
  ],
};
const offline = {
  targetPath: "note.txt",
  replacement: "updated",
  checkDescription: "Check the note",
};
const pr = { id: "plan", text: task.text, url: "https://github.com/test/project/pull/1" };
type State = {
  planningRunning: boolean;
  workspace: { identity: string } | null;
  plan: { identity: string; revision: number; status: string } | null;
  disclosure: { identity: string; request: { sources: { locator: string }[] } } | null;
};
const call = async (session: SessionRouter, action: string, payload: unknown) =>
  (await session.dispatch(action, payload)) as {
    ok: boolean;
    state: State;
    error?: { message: string };
  };

function planningEvents(session: SessionRouter) {
  const events: { status: string; running: boolean }[] = [];
  session.subscribe((event) => {
    const checked = validateWorkflowSessionEvent(event);
    if (checked.ok)
      events.push({
        status: checked.value.status,
        running: (session.snapshot() as State).planningRunning,
      });
  });
  return events;
}

test.skipIf(process.platform !== "linux")(
  "switching projects invalidates path inputs before the first draft",
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), "planning-workspaces-"));
    const session = new SessionRouter();
    const select = async (name: string) => {
      const root = join(tmp, name);
      await mkdir(root);
      await writeFile(join(root, "note.txt"), name);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      git("add", "note.txt");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      const discovered = await call(session, "workspace.discover", { root, exclusions: [] });
      expect(discovered.ok).toBe(true);
      return discovered.state.workspace!.identity;
    };
    try {
      await call(session, "model.offline", offline);
      const a = await select("A");
      const create = (workspaceIdentity: string) =>
        call(session, "planning.create", {
          id: "plan",
          inputs,
          paths: ["note.txt"],
          workspaceIdentity,
        });
      expect((await create(a)).ok).toBe(true);
      const b = await select("B");
      const stale = await call(session, "planning.preview", {});
      expect(stale.ok).toBe(false);
      expect(stale.state.disclosure).toBeNull();
      expect((await create(a)).ok).toBe(false);
      expect((await create(b)).ok).toBe(true);
      expect(
        (await call(session, "planning.preview", {})).state.disclosure?.request.sources,
      ).toContainEqual(expect.objectContaining({ locator: "selected-workspace", version: b }));
    } finally {
      await session.close();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test("a PR metadata failure publishes an idle snapshot and the same submission can succeed", async () => {
  const session = new SessionRouter({ githubToken: "planning-fixture-token" });
  const originalFetch = globalThis.fetch;
  const base = "a".repeat(40),
    head = "b".repeat(40),
    merge = "c".repeat(40);
  const repo = { full_name: "test/project", private: false };
  const content = Buffer.from("export const n = 1;\n");
  const sha = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
  const routes: Record<string, unknown> = {
    "/pulls/1": {
      title: "Add note",
      body: "",
      base: { sha: base, repo },
      head: { sha: head, repo },
    },
    [`/compare/${base}...${head}`]: { merge_base_commit: { sha: merge } },
    [`/git/trees/${merge}`]: { tree: [], truncated: false },
    [`/git/trees/${head}`]: {
      tree: [{ path: "note.ts", type: "blob", mode: "100644", sha, size: content.length }],
      truncated: false,
    },
    [`/git/blobs/${sha}`]: {
      sha,
      size: content.length,
      encoding: "base64",
      content: content.toString("base64"),
    },
    "/issues/1/comments": [],
    "/pulls/1/reviews": [],
    "/pulls/1/comments": [],
  };
  let denied = true;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (denied) return new Response(null, { status: 403 });
    const url = new URL(input instanceof Request ? input.url : input);
    const route = routes[url.pathname.replace(/^\/repos\/test\/project/, "")];
    return Response.json(route ?? {}, { status: route === undefined ? 404 : 200 });
  }) as typeof fetch;
  try {
    await call(session, "model.offline", offline);
    const events = planningEvents(session);
    const failure = await call(session, "planning.fromPullRequest", pr);
    expect(failure.ok).toBe(false);
    expect(failure.state.planningRunning).toBe(false);
    expect(events).toEqual([
      { status: "started", running: true },
      { status: "failed", running: false },
    ]);
    denied = false;
    expect((await call(session, "planning.fromPullRequest", pr)).ok).toBe(true);
    const preview = await call(session, "planning.preview", {});
    expect(preview.state.disclosure?.request.sources).toContainEqual(
      expect.objectContaining({ locator: pr.url }),
    );
  } finally {
    globalThis.fetch = originalFetch;
    await session.close();
  }
});

test("stopping PR preparation produces one cancellation even if metadata arrives late", async () => {
  const session = new SessionRouter({ githubToken: "planning-fixture-token" });
  const originalFetch = globalThis.fetch;
  const received = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(
    async () => {
      received.resolve();
      return response.promise;
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    const events = planningEvents(session);
    const preparation = call(session, "planning.fromPullRequest", pr);
    await received.promise;
    const stopped = await call(session, "planning.stop", {});
    expect(stopped.ok).toBe(true);
    expect(stopped.state.planningRunning).toBe(false);
    response.resolve(new Response(null, { status: 403 }));
    const result = await preparation;
    expect(result.ok).toBe(false);
    expect(result.state.planningRunning).toBe(false);
    expect(events).toEqual([
      { status: "started", running: true },
      { status: "cancelled", running: false },
    ]);
  } finally {
    response.resolve(new Response(null, { status: 403 }));
    globalThis.fetch = originalFetch;
    await session.close();
  }
});

test("a stop received after draft submission cannot cancel the committed plan", async () => {
  const session = new SessionRouter();
  try {
    await call(session, "model.offline", offline);
    await call(session, "planning.create", { id: "plan", inputs });
    const preview = await call(session, "planning.preview", {});
    const payload = { identity: preview.state.disclosure!.identity };
    await call(session, "planning.authorize", payload);
    const events = planningEvents(session);
    const result = await call(session, "planning.generate", payload);
    expect(result.state.plan?.status).toBe("draft");
    const late = await call(session, "planning.stop", {});
    expect(late.ok).toBe(false);
    expect(late.error?.message).toBe("No planning operation is running");
    expect(late.state.plan).toEqual(result.state.plan);
    expect(events.at(-1)).toEqual({ status: "completed", running: false });
    expect(
      (
        await call(session, "planning.confirm", {
          identity: result.state.plan!.identity,
          revision: result.state.plan!.revision,
        })
      ).ok,
    ).toBe(true);
  } finally {
    await session.close();
  }
});
