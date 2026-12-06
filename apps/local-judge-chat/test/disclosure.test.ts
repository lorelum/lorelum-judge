import { expect, test } from "bun:test";
import { createWorkspaceServer } from "../src/server.js";
import { ChatSession, type ChatSnapshot } from "../src/session.js";

function until(session: ChatSession, select: (state: ChatSnapshot) => boolean) {
  const { promise, resolve } = Promise.withResolvers<ChatSnapshot>();
  const unsubscribe = session.subscribe(check);
  function check() {
    const state = session.snapshot();
    if (select(state)) {
      unsubscribe();
      resolve(state);
    }
  }
  check();
  return promise;
}

test("approval is single-use and model redirects cannot forward the payload", async () => {
  const paths: string[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      paths.push(new URL(request.url).pathname);
      return Response.redirect(new URL("/unexpected", request.url), 307);
    },
  });
  try {
    const session = new ChatSession({ endpoint: provider.url.href, model: "test-model" });
    const started = session.dispatch("submit", { text: "Review the wording of this sentence." });
    if (!started.ok || !started.id) throw new Error("chat did not start");
    const preview = session.snapshot().active?.preview;
    if (!preview) throw new Error("missing disclosure preview");
    expect(preview.recipient).toBe(new URL("/chat/completions", provider.url).href);
    expect(paths).toEqual([]);
    expect(session.snapshot().active?.activity.counts).toEqual({ github: 0, model: 0 });
    expect(session.dispatch("approve", { id: "stale" }).ok).toBe(false);
    expect(session.dispatch("approve", { id: preview.id }).ok).toBe(true);
    expect(session.dispatch("approve", { id: preview.id }).ok).toBe(false);
    const failed = await until(session, ({ active }) => !active);
    expect(failed.last).toEqual({ id: started.id, status: "failed" });
    expect(paths).toEqual(["/chat/completions"]);
    expect(failed.turns.find(({ id }) => id === started.id)?.activity).toMatchObject({
      counts: { github: 0, model: 1 },
      calls: [{ kind: "model", label: "model.generate(test-model) · 普通对话", status: "failed" }],
    });
  } finally {
    provider.stop(true);
  }
});

test("a cross-origin request cannot approve a preview and cancelling prevents disclosure", async () => {
  let outbound = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      outbound++;
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    },
  });
  const session = new ChatSession({ endpoint: provider.url.href, model: "test-model" });
  const server = createWorkspaceServer({ session });
  try {
    const headers = { "X-Local-Workspace": "1" };
    const boot = await fetch(`${server.url}/api/bootstrap`, { headers });
    const { token } = (await boot.json()) as { token: string };
    const send = (action: string, payload: object, origin = server.url) =>
      fetch(`${server.url}/api/action/${action}`, {
        method: "POST",
        headers: {
          ...headers,
          Origin: origin,
          "X-CSRF-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    expect((await send("submit", { text: "What is the local time zone?" })).ok).toBe(true);
    const active = session.snapshot().active;
    if (!active?.preview) throw new Error("missing disclosure preview");
    const id = active.preview.id;
    expect((await send("approve", { id }, "https://example.invalid")).status).toBe(403);
    expect((await send("stop", { id: active.id })).ok).toBe(true);
    const stopped = await until(session, ({ active }) => !active);
    expect(stopped.last).toEqual({ id: active.id, status: "cancelled" });
    expect(session.dispatch("approve", { id }).ok).toBe(false);
    expect(outbound).toBe(0);
    expect(stopped.turns.find((turn) => turn.id === active.id)?.activity).toMatchObject({
      counts: { github: 0, model: 0 },
      calls: [],
    });
  } finally {
    server.stop();
    provider.stop(true);
  }
});
