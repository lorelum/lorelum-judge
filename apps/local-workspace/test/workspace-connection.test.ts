import { expect, test } from "bun:test";
import { SessionRouter } from "../src/session.js";
import {
  clearSubmittedDraft,
  WorkspaceConnection,
  workspaceInteraction,
} from "../src/workspace-connection.js";

test("subscribing samples the bootstrap gap; an older sample cannot undo a stop or resurrect another session", async () => {
  const session = new SessionRouter({
    configuredModel: { endpoint: "https://model.example.invalid/v1", config: { model: "fixture" } },
  });
  const bootstrap = session.snapshot();
  await session.dispatch("model.configured", {});
  const preview = await session.dispatch("chat.preview", {
    messages: [{ role: "user", content: "连接检查：请回复“连接成功”。" }],
  });
  expect(preview.ok).toBe(true);
  const current = session.snapshot();
  const controller = new AbortController();
  const samples: Promise<Response>[] = [Promise.resolve(Response.json({ state: current }))];
  const gap = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const connection = new WorkspaceConnection(async (url) => {
    if (url === "/api/bootstrap") return Response.json({ state: bootstrap, token: "local" });
    if (url === "/api/events")
      return new Response(
        new ReadableStream({
          start(c) {
            stream = c;
          },
        }),
      );
    const next = samples.shift();
    if (url !== "/api/state" || !next) throw new Error(`unexpected request: ${url}`);
    return next;
  });
  connection.subscribe(() => {
    if (connection.getView().state?.chatDisclosure) gap.resolve();
  });
  const connected = connection.connect(controller.signal);
  try {
    await gap.promise;
    expect(connection.getView().state?.chatDisclosure?.identity).toBe(
      current.chatDisclosure!.identity,
    );
    const stale = Promise.withResolvers<Response>();
    const running = {
      ...current,
      activeRuns: { ...current.activeRuns, chat: { identity: "ended", requestId: "older" } },
    };
    samples.push(stale.promise);
    const older = connection.refresh(controller.signal);
    // Progress samples between two lifecycle events can have the same sequence.
    samples.push(Promise.resolve(Response.json({ state: current })));
    await connection.refresh(controller.signal);
    stale.resolve(Response.json({ state: running }));
    await older;
    expect(connection.canSubmit()).toBe(true);
    for (const state of [
      { ...running, sequence: current.sequence - 1 },
      { ...running, sessionId: "foreign" },
    ]) {
      samples.push(Promise.resolve(Response.json({ state })));
      await connection.refresh(controller.signal);
      expect(workspaceInteraction(connection.getView()).stopAction).toBeNull();
    }
    const remote = Promise.withResolvers<void>();
    connection.subscribe(() => {
      if (!connection.getView().state?.chatDisclosure) remote.resolve();
    });
    const eventSample = Promise.withResolvers<Response>();
    samples.push(eventSample.promise);
    const unsubscribe = session.subscribe((event) => {
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    });
    const dismissed = await session.dispatch("chat.dismissPreview", {
      identity: current.chatDisclosure!.identity,
    });
    unsubscribe();
    expect(dismissed.ok).toBe(true);
    eventSample.resolve(Response.json({ state: dismissed.state }));
    await remote.promise;
    expect(connection.getView().state?.chatDisclosure).toBeNull();
  } finally {
    stream.close();
    await connected;
    await session.close();
  }
});

test.each([false, true])(
  "an early Stop follows its click; late failure restores only an untouched draft (edited=%s)",
  async (edited) => {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: "https://model.example.invalid/v1",
        config: { model: "fixture" },
      },
    });
    await session.dispatch("model.configured", {});
    const state = session.snapshot();
    const signal = new AbortController().signal;
    const release = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async () => {
        received.resolve();
        await release.promise;
        return Response.json({ choices: [{ message: { content: "late reply" } }] });
      },
      { preconnect: originalFetch.preconnect },
    );
    const cancelled: string[] = [];
    let sends = 0;
    const connection = new WorkspaceConnection(async (url, options) => {
      if (url === "/api/bootstrap") return Response.json({ state, token: "local" });
      if (url === "/api/events") return new Response(null, { status: 503 });
      if (url === "/api/state") return Response.json({ state: session.snapshot() });
      const body = JSON.parse(String(options.body));
      if (url === "/api/action/chat.send") {
        sends++;
        return Response.json({ result: await session.dispatch("chat.send", body) });
      }
      if (url === "/api/action/chat.cancel") {
        cancelled.push(body.identity);
        return Response.json({ result: await session.dispatch("chat.cancel", body) });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    try {
      await connection.connect(signal);
      const original = { text: "first question" };
      let draft = original;
      const payload = {
        selectionId: state.model!.selectionId!,
        turnId: "this-click",
        messages: [{ role: "user" as const, content: draft.text }],
      };
      const submit = () =>
        clearSubmittedDraft(draft, (update) => {
          draft = typeof update === "function" ? update(draft) : update;
        });
      const sent = connection.sendChat(payload, submit);
      await connection.sendChat(payload, submit); // second handler before React has rendered
      expect(sends).toBe(1);
      expect(draft.text).toBe("");
      const early = workspaceInteraction(connection.getView());
      expect(early).toMatchObject({ stopAction: "chat", poll: true, hostRunning: false });
      const stopped = connection.stop(early.stopTarget);
      await connection.stop(early.stopTarget);
      if (edited) draft = { text: "next question" };
      await received.promise;
      const active = session.snapshot().activeRuns.chat!;
      expect(active.requestId).toBe(payload.turnId);
      // The start response is still waiting for the deterministic provider. The first
      // sample that acknowledges this click must wake the waiting Stop exactly once.
      await connection.refresh(signal);
      await stopped;
      expect(session.snapshot().activeRuns.chat).toBeNull();
      release.resolve();
      await sent;
      expect(cancelled).toEqual([active.identity]);
      expect(draft.text).toBe(edited ? "next question" : "first question");
      expect(connection.canSubmit()).toBe(true);
      expect(connection.getView().state?.chatTurns.at(-1)?.status).toBe("cancelled");
    } finally {
      release.resolve();
      globalThis.fetch = originalFetch;
      await session.close();
    }
  },
);

test("a pending settings request prevents a second submission but never offers Stop or starts polling", async () => {
  const session = new SessionRouter();
  const state = session.snapshot();
  const release = Promise.withResolvers<void>();
  const connection = new WorkspaceConnection(async (url) => {
    if (url === "/api/bootstrap") return Response.json({ state, token: "local" });
    if (url === "/api/events") return new Response(null, { status: 503 });
    await release.promise;
    return Response.json({ result: await session.dispatch("model.configured", {}) });
  });
  try {
    await connection.connect(new AbortController().signal);
    const save = connection.action("model.configured", {});
    expect(workspaceInteraction(connection.getView())).toMatchObject({
      canStart: false,
      stopAction: null,
      hostRunning: false,
      poll: false,
    });
    expect(connection.beginDisclosure("planning", "preview")).toBeNull();
    release.resolve();
    await save;
    expect(connection.canSubmit()).toBe(true);
  } finally {
    release.resolve();
    await session.close();
  }
});
