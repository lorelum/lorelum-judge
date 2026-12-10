import { expect, test } from "bun:test";
import { validateWorkflowSessionEvent } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import { type ActiveRuns, SubmittedTask } from "../src/task-stop.js";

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
          return { id: turnId, start: () => call("chat.send", { messages, selectionId, turnId }) };
        }
        const preview = await call("chat.preview", {
          messages: [{ role: "user", content: "连接检查：请回复“连接成功”。" }],
        });
        const { identity } = preview.state.chatDisclosure!;
        expect((await call("chat.authorize", { identity })).ok).toBe(true);
        return { id: identity, start: () => call("chat.generate", { identity }) };
      };
      const a = await prepare("first");
      const first = a.start();
      const original = state().activeRuns.chat!;
      expect(original.requestId).toBe(a.id);
      expect((await call("chat.cancel", { identity: original.identity })).ok).toBe(true);

      const b = await prepare("second");
      if (kind === "connection") {
        const stalePreview = await call("chat.dismissPreview", { identity: a.id });
        expect(stalePreview.ok).toBe(false);
        expect(stalePreview.state.chatDisclosure?.identity).toBe(b.id);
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
        const dismissed = await call("chat.dismissPreview", { identity: preview.id });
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

test("a stop before a rejected start cannot attach to its replacement", async () => {
  const submission = new SubmittedTask("review", "a");
  const earlyStop = submission.stop(null);
  submission.observe({ requestId: "b", identity: "run-b" });
  submission.finish();
  expect(await earlyStop).toBeNull();
});
