import { expect, test } from "bun:test";
import { SessionRouter } from "../src/session.js";
import { decodeWorkspaceCommand } from "../src/workspace-actions.js";
import {
  clearSubmittedDraft,
  WorkspaceConnection,
  workspaceInteraction,
} from "../src/workspace-connection.js";
import { call } from "./session-fixtures.js";

test("subscribing samples the bootstrap gap; an older sample cannot undo a stop or resurrect another session", async () => {
  const session = new SessionRouter({
    configuredModel: { endpoint: "https://model.example.invalid/v1", config: { model: "fixture" } },
  });
  const bootstrap = session.snapshot();
  await call(session, "model.configured", {});
  const preview = await call(session, "chat.preview", {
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
    if (url === "/api/action/chat.cancel")
      return Response.json({ result: { ok: true, state: current } });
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
    const older = connection.refresh();
    // A stop can return before a progress sample taken at the same lifecycle sequence.
    expect(await connection.action("chat.cancel", { identity: "ended" })).not.toBeNull();
    stale.resolve(Response.json({ state: running }));
    await older;
    expect(connection.canSubmit()).toBe(true);
    for (const state of [
      { ...running, sequence: current.sequence - 1 },
      { ...running, sessionId: "foreign" },
    ]) {
      samples.push(Promise.resolve(Response.json({ state })));
      await connection.refresh();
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
    const dismissed = await call(session, "chat.dismissPreview", {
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

test.each(["success", "failure", "unmount"] as const)(
  "SSE burst and poll share the gap sample and one trailing snapshot (first sample: %s)",
  async (outcome) => {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: "https://model.example.invalid/v1",
        config: { model: "fixture" },
      },
    });
    const bootstrap = session.snapshot();
    const frames: string[] = [];
    const unsubscribe = session.subscribe((event) => {
      frames.push(`data: ${JSON.stringify(event)}\n\n`);
    });
    const controller = new AbortController();
    try {
      await call(session, "model.configured", {});
      const latest = await call(session, "chat.preview", {
        messages: [{ role: "user", content: "连接检查：请回复“连接成功”。" }],
      });
      expect(latest.ok).toBe(true);
      expect(frames.length).toBeGreaterThan(1);
      const first = Promise.withResolvers<Response>();
      const trailing = Promise.withResolvers<Response>();
      const trailingStarted = Promise.withResolvers<void>();
      let samples = 0;
      let active = 0;
      let peak = 0;
      let firstSignal: AbortSignal | null | undefined;
      const connection = new WorkspaceConnection(async (url, options) => {
        if (url === "/api/bootstrap") return Response.json({ state: bootstrap, token: "local" });
        if (url === "/api/events") return new Response(frames.join(""));
        if (url !== "/api/state") throw new Error(`unexpected request: ${url}`);
        peak = Math.max(peak, ++active);
        samples++;
        try {
          if (samples === 1) {
            firstSignal = options.signal;
            return await first.promise;
          }
          trailingStarted.resolve();
          return await trailing.promise;
        } finally {
          active--;
        }
      });
      // The finite stream gives a barrier after all its frames, with the gap GET still pending.
      await connection.connect(controller.signal);
      const polled = connection.refresh();
      expect(connection.getView().events.length).toBe(frames.length);
      expect(samples).toBe(1);
      if (outcome === "unmount") {
        controller.abort();
        expect(firstSignal?.aborted).toBe(true);
        first.resolve(Response.json({ state: latest.state }));
        await polled;
        expect(connection.getView().state?.chatDisclosure).toBeNull();
        expect(samples).toBe(1);
      } else {
        if (outcome === "failure") first.reject(new Error("sample failed"));
        else first.resolve(Response.json({ state: bootstrap }));
        await trailingStarted.promise;
        trailing.resolve(Response.json({ state: latest.state }));
        await polled;
        expect(samples).toBe(2);
        expect(connection.getView().state?.chatDisclosure?.identity).toBe(
          latest.state.chatDisclosure!.identity,
        );
      }
      expect(peak).toBe(1);
    } finally {
      controller.abort();
      unsubscribe();
      await session.close();
    }
  },
);

test.each([false, true])(
  "an early Stop follows its click; late failure restores only an untouched draft (edited=%s)",
  async (edited) => {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: "https://model.example.invalid/v1",
        config: { model: "fixture" },
      },
    });
    await call(session, "model.configured", {});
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
      const command = decodeWorkspaceCommand(
        url.slice("/api/action/".length),
        JSON.parse(String(options.body)),
      );
      if (command?.action === "chat.send") sends++;
      else if (command?.action === "chat.cancel") cancelled.push(command.payload.identity);
      else throw new Error(`unexpected request: ${url}`);
      return Response.json({ result: await session.execute(command) });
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
      await connection.refresh();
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
    return Response.json({ result: await call(session, "model.configured", {}) });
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

test("losing the host preserves the last confirmed turn and never replays a Send", async () => {
  const session = new SessionRouter();
  const state = session.snapshot();
  const running = {
    ...state,
    activeRuns: { ...state.activeRuns, review: { identity: "run", requestId: "turn" } },
  };
  let unavailable = true;
  const sent: string[] = [];
  const connection = new WorkspaceConnection(async (url) => {
    if (url === "/api/bootstrap") return Response.json({ state: running, token: "local" });
    if (url === "/api/events") return new Response(null, { status: 503 });
    if (url === "/api/state") {
      if (unavailable) throw new Error("offline");
      return Response.json({ state });
    }
    sent.push(url);
    return new Response(null, { status: 400 });
  });
  try {
    await connection.connect(new AbortController().signal);
    const confirmed = connection.getView();
    await connection.refresh();
    const lost = connection.getView();
    expect(lost.connectionIssue).toBe("unavailable");
    expect(lost.state).toBe(confirmed.state);
    expect(lost.confirmedAt).toBe(confirmed.confirmedAt);
    expect(workspaceInteraction(lost)).toMatchObject({
      canStart: false,
      hostRunning: false,
      stopAction: null,
    });
    await connection.action("evaluation.retry", { turnId: "turn" });
    unavailable = false;
    await connection.refresh();
    expect(connection.canSubmit()).toBe(true);
    expect(sent).toEqual([]);
  } finally {
    await session.close();
  }
});

test("a saved diagnostic UUID only retrieves that record; it cannot resume a run or replace the transcript", async () => {
  const session = new SessionRouter();
  const state = session.snapshot();
  const id = crypto.randomUUID();
  const trace = {
    id,
    startedAt: 1,
    updatedAt: 2,
    stage: "formal",
    status: "running",
    githubRequests: 0,
    modelRequests: 1,
    calls: [{ stage: "formal", startedAt: 2 }],
  } satisfies Awaited<ReturnType<WorkspaceConnection["readTrace"]>>;
  const requests: string[] = [];
  const connection = new WorkspaceConnection(async (url, init) => {
    if (url === "/api/bootstrap") return Response.json({ state, token: "local" });
    if (url === "/api/events") return new Response(null, { status: 503 });
    requests.push(`${init.method ?? "GET"} ${url}`);
    const headers = new Headers(init.headers);
    if (headers.get("X-CSRF-Token") !== "local" || headers.get("X-Local-Workspace") !== "1")
      return new Response(null, { status: 403 });
    return Response.json(trace);
  });
  try {
    await connection.connect(new AbortController().signal);
    await expect(connection.readTrace("../other")).rejects.toThrow("UUID");
    expect(await connection.readTrace(id.toUpperCase())).toEqual(trace);
    const other = crypto.randomUUID();
    await expect(connection.readTrace(other)).rejects.toThrow("不匹配");
    expect(requests).toEqual([`GET /api/review-traces/${id}`, `GET /api/review-traces/${other}`]);
    expect(connection.getView().state?.reviewTurns).toEqual([]);
    expect(workspaceInteraction(connection.getView()).stopAction).toBeNull();
  } finally {
    await session.close();
  }
});
