import { expect, test } from "bun:test";
import { validateWorkflowSessionEvents } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import type { ChatMessage, WorkflowEvent, WorkspaceState } from "../src/workspace-contract.js";
import {
  approvalFor,
  call,
  connectionTestMessages,
  offline,
  selectedModel,
  sources,
  success,
  task,
} from "./session-fixtures.js";

test("chat directly sends only explicit ordinary messages; the isolated connection test still requires approval", async () => {
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.json());
      return Response.json({
        choices: [{ message: { content: requests.length === 1 ? "Hello back" : "Second answer" } }],
      });
    },
  });
  try {
    const secret = "chat-test-secret";
    const session = new SessionRouter({
      configuredModel: {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        apiKey: secret,
        config: { model: "local-chat", temperature: 0.5 },
      },
    });
    await call(session, "model.offline", offline);
    const firstMessages = [{ role: "user", content: "Hello" }] as const;
    expect((await session.dispatch("chat.send", { messages: firstMessages })).ok).toBe(false);
    const selected = await call(session, "model.configured", {});
    const selectionId = selectedModel(selected.state).selectionId;
    expect(selectionId).toBeTruthy();
    expect((await session.dispatch("chat.send", { messages: firstMessages })).ok).toBe(false);
    expect((await call(session, "chat.preview", { messages: firstMessages })).ok).toBe(false);
    expect(
      (
        await call(session, "chat.preview", {
          messages: [...firstMessages, ...connectionTestMessages],
        })
      ).ok,
    ).toBe(false);
    expect(requests).toHaveLength(0);
    const first = await call(session, "chat.send", { selectionId, messages: firstMessages });
    expect(first.ok).toBe(true);
    expect(first.state.chatDisclosure).toBeNull();
    expect(first.state.chat.messages).toEqual([
      ...firstMessages,
      { role: "assistant", content: "Hello back" },
    ]);
    const observed: { event: WorkflowEvent; state: WorkspaceState }[] = [];
    const unsubscribe = session.subscribe((event) => {
      observed.push({ event, state: session.snapshot() });
    });
    const current = await call(session, "chat.preview", { messages: connectionTestMessages });
    expect(current.state.chatDisclosure?.request.messages).toEqual(connectionTestMessages);
    expect(current.state.chatDisclosure?.request.config.model).toBe("local-chat");
    const approval = approvalFor(current.state.chatDisclosure!.identity);
    expect((await call(session, "chat.generate", approval)).ok).toBe(false);
    expect(requests).toHaveLength(1);
    await call(session, "chat.authorize", approval);
    const reply = await call(session, "chat.generate", approval);
    unsubscribe();
    expect(
      observed.map(({ state }) => ({
        sequence: state.sequence,
        authorized: state.chatDisclosure?.authorized ?? null,
        status: state.chat.status,
      })),
    ).toEqual([
      { sequence: current.state.sequence, authorized: false, status: "completed" },
      { sequence: current.state.sequence + 1, authorized: true, status: "completed" },
      { sequence: current.state.sequence + 2, authorized: null, status: "running" },
      { sequence: current.state.sequence + 3, authorized: null, status: "completed" },
    ]);
    expect(validateWorkflowSessionEvents(observed.map(({ event }) => event)).ok).toBe(true);
    expect(reply.ok).toBe(true);
    expect(reply.state.chat).toEqual(first.state.chat);
    expect((await call(session, "chat.generate", approval)).ok).toBe(false);
    const secondMessages = [
      ...reply.state.chat.messages,
      { role: "user", content: "Continue" },
    ] as const;
    const continued = await call(session, "chat.send", {
      selectionId,
      messages: secondMessages,
    });
    expect(continued.state.chat.messages).toEqual([
      ...secondMessages,
      { role: "assistant", content: "Second answer" },
    ]);
    expect(requests).toEqual([
      { model: "local-chat", messages: firstMessages, stream: false, temperature: 0.5 },
      { model: "local-chat", messages: connectionTestMessages, stream: false, temperature: 0.5 },
      { model: "local-chat", messages: secondMessages, stream: false, temperature: 0.5 },
    ]);
    expect(JSON.stringify(continued)).not.toContain(secret);
    const sensitive = await call(session, "chat.send", {
      selectionId,
      messages: [{ role: "user", content: `Do not send ${secret}` }],
    });
    expect(sensitive.error?.message).toBe("Credential disclosure refused");
    expect(JSON.stringify(sensitive)).not.toContain(secret);
    expect(requests).toHaveLength(3);
  } finally {
    server.stop(true);
  }
});

test("ordinary continuation sends only retained successful turns from the current selection", async () => {
  let received: ChatMessage[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { messages: ChatMessage[] };
      received = body.messages;
      const prompt = received.at(-1)!.content;
      if (prompt === "fail") return new Response(null, { status: 503 });
      return Response.json({ choices: [{ message: { content: `reply: ${prompt}` } }] });
    },
  });
  try {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        config: { model: "local-chat" },
      },
    });
    let selectionId = selectedModel(
      success(await call(session, "model.configured", {})),
    ).selectionId;
    const send = (content: string) =>
      call(session, "chat.send", {
        selectionId,
        includeRetainedContext: true,
        messages: [{ role: "user", content }],
      });
    const retained: ChatMessage[] = [];
    for (let i = 1; i <= 42; i++) {
      const prompt = `turn ${i}`;
      if (i > 40) retained.splice(0, 2);
      retained.push({ role: "user", content: prompt });
      const result = await send(prompt);
      expect(result.ok).toBe(true);
      expect(received).toEqual(retained);
      retained.push({ role: "assistant", content: `reply: ${prompt}` });
      expect(result.state.chat.messages).toEqual(retained);
    }

    selectionId = selectedModel(success(await call(session, "model.configured", {}))).selectionId;
    expect((await send("new selection")).ok).toBe(true);
    expect(received).toEqual([{ role: "user", content: "new selection" }]);
    expect((await send("fail")).ok).toBe(false);
    const stopOnStart = session.subscribe((event) => {
      if (event.stage === "started")
        void session.dispatch("chat.cancel", {
          identity: session.snapshot().activeRuns.chat!.identity,
        });
    });
    const cancelled = await send("cancel");
    stopOnStart();
    expect(cancelled.ok).toBe(false);
    const preview = await call(session, "chat.preview", { messages: connectionTestMessages });
    const approval = approvalFor(preview.state.chatDisclosure!.identity);
    await call(session, "chat.authorize", approval);
    expect((await call(session, "chat.generate", approval)).ok).toBe(true);
    expect((await send("continue")).ok).toBe(true);
    expect(received).toEqual([
      { role: "user", content: "new selection" },
      { role: "assistant", content: "reply: new selection" },
      { role: "user", content: "continue" },
    ]);
  } finally {
    server.stop(true);
  }
});

test("chat failure and reentrant cancellation publish state without sending a cancelled request", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("private failure", { status: 503 });
    },
  });
  try {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        config: { model: "local-chat" },
      },
    });
    const selected = await call(session, "model.configured", {});
    const selectionId = selectedModel(selected.state).selectionId;
    const messages = [{ role: "user", content: "Hello" }] as const;
    const snapshots: WorkspaceState[] = [];
    const unsubscribe = session.subscribe(() => snapshots.push(session.snapshot()));
    const failed = await call(session, "chat.send", { selectionId, messages });
    expect(failed.ok).toBe(false);
    expect(failed.error?.message).toContain("HTTP 503");
    expect(failed.error?.message).not.toContain("private failure");
    expect(failed.state.chat.status).toBe("failed");
    expect(snapshots.map((state) => state.chat.status)).toEqual(["running", "failed"]);
    expect(snapshots.map((state) => state.sequence)).toEqual([
      selected.state.sequence + 1,
      selected.state.sequence + 2,
    ]);
    const stopOnStart = session.subscribe((event) => {
      if (event.stage === "started")
        void session.dispatch("chat.cancel", {
          identity: session.snapshot().activeRuns.chat!.identity,
        });
    });
    const cancelled = await call(session, "chat.send", { selectionId, messages });
    stopOnStart();
    unsubscribe();
    expect(cancelled.ok).toBe(false);
    expect(cancelled.error?.message).toBe("Chat was superseded");
    expect(cancelled.state.chat.status).toBe("idle");
    expect(snapshots.slice(-2).map((state) => state.chat.status)).toEqual(["running", "idle"]);
    expect(snapshots.at(-1)!.sequence).toBe(snapshots.at(-2)!.sequence + 1);
    expect(calls).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("chat authorization is invalidated by model and plan changes", async () => {
  const session = new SessionRouter({
    configuredModel: { endpoint: "https://example.com/v1", config: { model: "example" } },
  });
  await call(session, "model.configured", {});
  const messages = connectionTestMessages;
  const preview = await call(session, "chat.preview", { messages });
  const approval = approvalFor(preview.state.chatDisclosure!.identity);
  await call(session, "chat.authorize", approval);
  await call(session, "model.configured", {});
  expect((await call(session, "chat.generate", approval)).ok).toBe(false);
  const next = await call(session, "chat.preview", { messages });
  const nextApproval = approvalFor(next.state.chatDisclosure!.identity);
  await call(session, "chat.authorize", nextApproval);
  const created = await call(session, "planning.create", {
    id: "plan",
    inputs: { task, sources },
  });
  expect(created.state.chatDisclosure).toBeNull();
  expect((await call(session, "chat.generate", nextApproval)).ok).toBe(false);
});

test("a superseded chat cannot overwrite the current conversation", async () => {
  const requestStarted = Promise.withResolvers<void>();
  const responseReleased = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      requestStarted.resolve();
      await responseReleased.promise;
      return Response.json({ choices: [{ message: { content: "Stale reply" } }] });
    },
  });
  try {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        config: { model: "local-chat" },
      },
    });
    const selected = await call(session, "model.configured", {});
    const generating = call(session, "chat.send", {
      selectionId: selectedModel(selected.state).selectionId,
      messages: [{ role: "user", content: "First" }],
    });
    await requestStarted.promise;
    const replacement = await call(session, "chat.preview", {
      messages: connectionTestMessages,
    });
    expect(replacement.ok).toBe(true);
    responseReleased.resolve();
    const stale = await generating;
    expect(stale.ok).toBe(false);
    expect(stale.state.chat.status).toBe("idle");
    expect(stale.state.chat.messages).toEqual([]);
    expect(stale.state.chatDisclosure?.identity).toBe(replacement.state.chatDisclosure?.identity);
  } finally {
    responseReleased.resolve();
    server.stop(true);
  }
});
