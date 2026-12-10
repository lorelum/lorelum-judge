import { expect, test } from "bun:test";
import { validateWorkflowSessionEvent } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import { type ActiveRuns, SubmittedTask, submitDisclosure } from "../src/task-stop.js";

test.each(["ordinary", "connection"])(
  "a delayed stop cannot cancel the next %s chat",
  async (kind) => {
    const originalFetch = globalThis.fetch;
    const release = Promise.withResolvers<void>();
    globalThis.fetch = Object.assign(
      async () => {
        await release.promise;
        return Response.json({ choices: [{ message: { content: "late reply" } }] });
      },
      { preconnect: originalFetch.preconnect },
    );
    const session = new SessionRouter({
      configuredModel: { endpoint: "http://127.0.0.1:1/v1", config: { model: "local-chat" } },
    });
    type State = {
      activeRuns: ActiveRuns;
      chatDisclosure: { identity: string } | null;
      model: { selectionId: string };
      chat: { messages: unknown[] };
    };
    const state = () => session.snapshot() as State;
    const call = async (action: string, data: unknown) =>
      (await session.dispatch(action, data)) as { ok: boolean; state: State };
    const lifecycle: { id: string | null; status: string }[] = [];
    session.subscribe((event) => {
      const checked = validateWorkflowSessionEvent(event);
      if (checked.ok && ["started", "cancelled"].includes(checked.value.status))
        lifecycle.push({ id: checked.value.actionId, status: checked.value.status });
    });
    try {
      const selected = await call("model.configured", {});
      const prepare = async (turnId: string) => {
        if (kind === "ordinary") {
          const messages = [{ role: "user", content: turnId }];
          const selectionId = selected.state.model.selectionId;
          return {
            id: turnId,
            previewId: null,
            start: () => call("chat.send", { messages, selectionId, turnId }),
          };
        }
        const preview = await call("chat.preview", {
          messages: [{ role: "user", content: "连接检查：请回复“连接成功”。" }],
        });
        const { identity } = preview.state.chatDisclosure!;
        const { approval } = submitDisclosure("chat", identity);
        expect((await call("chat.authorize", approval)).ok).toBe(true);
        return {
          id: approval.requestId,
          previewId: identity,
          start: () => call("chat.generate", approval),
        };
      };
      const a = await prepare("first");
      const first = a.start();
      const original = state().activeRuns.chat!;
      expect(original.requestId).toBe(a.id);
      expect((await call("chat.cancel", { identity: original.identity })).ok).toBe(true);

      const b = await prepare("second");
      if (kind === "connection") {
        const stalePreview = await call("chat.dismissPreview", { identity: a.previewId });
        expect(stalePreview.ok).toBe(false);
        expect(b.previewId).toEqual(stalePreview.state.chatDisclosure?.identity ?? null);
      }
      const submission = new SubmittedTask("chat", b.id);
      const earlyStop = submission.stop(original); // Click before B's started event has reached the tab.
      const second = b.start();
      const replacement = state().activeRuns.chat!;
      expect(replacement.requestId).toBe(b.id);
      for (const payload of [{}, { identity: original.identity }]) {
        const stale = await call("chat.cancel", payload);
        expect(stale.ok).toBe(false);
        expect(stale.state.activeRuns.chat).toEqual(replacement);
      }
      submission.observe(replacement);
      const identity = await earlyStop;
      expect(identity).toBe(replacement.identity);
      expect((await call("chat.cancel", { identity })).ok).toBe(true);
      expect((await call("chat.cancel", { identity })).ok).toBe(false);
      release.resolve();
      expect((await first).ok).toBe(false);
      expect((await second).ok).toBe(false);
      expect(state().chat.messages).toEqual([]);
      expect(state().activeRuns.chat).toBeNull();
      if (kind === "connection") {
        const preview = await prepare("third");
        const dismissed = await call("chat.dismissPreview", { identity: preview.previewId });
        expect(dismissed.ok).toBe(true);
        expect(dismissed.state.chatDisclosure).toBeNull();
        expect((await preview.start()).ok).toBe(false);
      }
      expect(lifecycle.map((event) => event.status)).toEqual([
        "started",
        "cancelled",
        "started",
        "cancelled",
      ]);
      expect(lifecycle[1]?.id).toBe(lifecycle[0]?.id);
      expect(lifecycle[3]?.id).toBe(lifecycle[2]?.id);
      expect(lifecycle[0]?.id).not.toBe(lifecycle[2]?.id);
    } finally {
      release.resolve();
      globalThis.fetch = originalFetch;
      await session.close();
    }
  },
);

test.each(["planning", "chat"] as const)(
  "two tabs approving the same %s preview cannot claim each other's run",
  async (kind) => {
    const originalFetch = globalThis.fetch;
    const release = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    let requests = 0;
    let holdResponse = false;
    globalThis.fetch = Object.assign(
      async () => {
        requests++;
        if (holdResponse) {
          received.resolve();
          await release.promise;
        }
        return Response.json({ choices: [{ message: { content: "late reply" } }] });
      },
      { preconnect: originalFetch.preconnect },
    );
    const session = new SessionRouter({
      configuredModel: { endpoint: "http://127.0.0.1:1/v1", config: { model: "configured" } },
    });
    type State = {
      planningSessionIdentity: string | null;
      disclosure: { identity: string } | null;
      chatDisclosure: { identity: string } | null;
      activeRuns: ActiveRuns;
    };
    const call = async (action: string, payload: unknown) =>
      (await session.dispatch(action, payload)) as { ok: boolean; state: State };
    const preview = async () => {
      if (kind === "chat") {
        const result = await call("chat.preview", {
          messages: [{ role: "user", content: "连接检查：请回复“连接成功”。" }],
        });
        return result.state.chatDisclosure!.identity;
      }
      const task = {
        schema: "lorelum.judge.task-contract/v1",
        id: "task",
        taskClass: "code",
        text: "Update the note",
      };
      const source = {
        id: "request",
        kind: "user",
        locator: "user",
        version: "1",
        content: task.text,
        status: "available",
      };
      const created = await call("planning.create", {
        id: "plan",
        inputs: { task, sources: [source] },
      });
      const result = await call("planning.preview", {
        identity: created.state.planningSessionIdentity,
      });
      return result.state.disclosure!.identity;
    };
    try {
      await call("model.configured", {});
      const abandoned = submitDisclosure(kind, await preview());
      const authorizing = call(`${kind}.authorize`, abandoned.approval);
      const stoppedBeforeAuthorization = abandoned.task.stop(null);
      expect((await authorizing).ok).toBe(true);
      expect((await call(`${kind}.dismissPreview`, abandoned.approval)).ok).toBe(true);
      abandoned.task.finish();
      expect(await stoppedBeforeAuthorization).toBeNull();
      expect((await call(`${kind}.generate`, abandoned.approval)).ok).toBe(false);

      const identity = await preview();
      const a = submitDisclosure(kind, identity);
      const b = submitDisclosure(kind, identity);
      expect((await call(`${kind}.authorize`, { identity })).ok).toBe(false);
      expect((await call(`${kind}.authorize`, a.approval)).ok).toBe(true);
      expect((await call(`${kind}.generate`, { identity })).ok).toBe(false);
      expect((await call(`${kind}.dismissPreview`, b.approval)).ok).toBe(false);
      expect((await call(`${kind}.generate`, b.approval)).ok).toBe(false);
      expect(requests).toBe(0);

      // B is still waiting for its authorization response when A's run becomes visible.
      const bAuthorizing = call(`${kind}.authorize`, b.approval);
      holdResponse = true;
      const generating = call(`${kind}.generate`, a.approval);
      const run = (session.snapshot() as State).activeRuns[kind]!;
      const bStop = b.task.stop(run);
      expect((await bAuthorizing).ok).toBe(false);
      b.task.finish();
      expect(await bStop).toBeNull();
      expect((await call(`${kind}.generate`, a.approval)).ok).toBe(false); // no replay
      await received.promise;
      expect((session.snapshot() as State).activeRuns[kind]).toEqual(run);

      // A stop in the initiating tab may precede its first active-run snapshot.
      const aStop = a.task.stop(null);
      a.task.observe(run);
      expect(await aStop).toBe(run.identity);
      // A tab with no local submission may also explicitly stop this observed run.
      const stop = kind === "chat" ? "chat.cancel" : "planning.stop";
      expect((await call(stop, { identity: run.identity })).ok).toBe(true);
      release.resolve();
      expect((await generating).ok).toBe(false);
      expect(requests).toBe(1);
    } finally {
      release.resolve();
      globalThis.fetch = originalFetch;
      await session.close();
    }
  },
);

test("a stop before a rejected start cannot attach to its replacement", async () => {
  const submission = new SubmittedTask("review", "a");
  const earlyStop = submission.stop(null);
  submission.observe({ requestId: "b", identity: "run-b" });
  submission.finish();
  expect(await earlyStop).toBeNull();
});
