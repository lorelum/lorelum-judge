import { expect, test } from "bun:test";
import { validateWorkflowSessionEvents } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import { decodeWorkspaceCommand } from "../src/workspace-actions.js";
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
    expect(
      (await call(session, "chat.send", { selectionId: "offline", messages: firstMessages })).ok,
    ).toBe(false);
    const selected = await call(session, "model.configured", {});
    const selectionId = selectedModel(selected.state).selectionId;
    expect(selectionId).toBeTruthy();
    expect(decodeWorkspaceCommand("chat.send", { messages: firstMessages })).toBeNull();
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
    expect(first.state.chat).toEqual({ status: "completed" });
    expect(first.state.chatTurns).toMatchObject([{ userText: "Hello", reply: "Hello back" }]);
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
    expect(reply.state.chatTurns).toEqual(first.state.chatTurns);
    expect((await call(session, "chat.generate", approval)).ok).toBe(false);
    const secondMessages = [
      ...firstMessages,
      { role: "assistant", content: "Hello back" },
      { role: "user", content: "Continue" },
    ] as const;
    const continued = await call(session, "chat.send", {
      selectionId,
      messages: secondMessages,
    });
    expect(continued.state.chatTurns).toMatchObject([
      { userText: "Hello", reply: "Hello back" },
      { userText: "Continue", reply: "Second answer" },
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
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls++;
      const body = (await request.json()) as { messages: ChatMessage[] };
      received = body.messages;
      const prompt = received.at(-1)!.content;
      if (prompt === "fail") return new Response("private failure", { status: 503 });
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
    }
    expect(
      session.snapshot().chatTurns.flatMap(({ userText, reply }) => [userText, reply]),
    ).toEqual(retained.map(({ content }) => content));

    selectionId = selectedModel(success(await call(session, "model.configured", {}))).selectionId;
    const { sequence } = success(await send("new selection"));
    expect(received).toEqual([{ role: "user", content: "new selection" }]);

    const callsBeforeFailure = calls;
    const published: [number, WorkspaceState["chat"]["status"]][] = [];
    const unsubscribe = session.subscribe((event) => {
      const state = session.snapshot();
      published.push([state.sequence, state.chat.status]);
      if (event.stage === "started" && state.chatTurns.at(-1)?.userText === "cancel")
        void call(session, "chat.cancel", {
          identity: state.activeRuns.chat!.identity,
        });
    });
    const failed = await send("fail");
    expect(failed.ok).toBe(false);
    expect(failed.error?.message).toContain("HTTP 503");
    expect(JSON.stringify(failed)).not.toContain("private failure");
    expect(failed.state.chat.status).toBe("failed");
    const cancelled = await send("cancel");
    unsubscribe();
    expect(cancelled.ok).toBe(false);
    expect(cancelled.error?.message).toBe("Chat was superseded");
    expect(cancelled.state.chat.status).toBe("idle");
    expect(published).toEqual([
      [sequence + 1, "running"],
      [sequence + 2, "failed"],
      [sequence + 3, "running"],
      [sequence + 4, "idle"],
    ]);
    expect(calls).toBe(callsBeforeFailure + 1);

    const preview = await call(session, "chat.preview", { messages: connectionTestMessages });
    const approval = approvalFor(preview.state.chatDisclosure!.identity);
    await call(session, "chat.authorize", approval);
    expect((await call(session, "chat.generate", approval)).ok).toBe(true);
    expect(received).toEqual([...connectionTestMessages]);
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
    expect(stale.state.chatTurns).toMatchObject([
      { userText: "First", reply: null, status: "cancelled" },
    ]);
    expect(stale.state.chatDisclosure?.identity).toBe(replacement.state.chatDisclosure?.identity);
  } finally {
    responseReleased.resolve();
    server.stop(true);
  }
});
