import { expect, test } from "bun:test";
import type { WorkflowSessionEvent } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";

test("recent action history evicts old previews and updates the current decision in place", async () => {
  const session = new SessionRouter({
    configuredModel: { endpoint: "http://localhost:1234/v1", config: { model: "local" } },
  });
  try {
    await session.dispatch("model.configured", {});
    const messages = [{ role: "user", content: "连接检查：请回复“连接成功”。" }];
    const previews: string[] = [];
    session.subscribe((event) => {
      const { stage, actionId } = event as WorkflowSessionEvent;
      if (stage === "proposed" && actionId) previews.push(actionId);
    });
    for (let i = 0; i < 205; i++) {
      await session.dispatch("chat.preview", { messages });
    }
    expect(previews).toHaveLength(205);
    const { chatDisclosure } = session.snapshot() as { chatDisclosure: { identity: string } };
    const decision = (await session.dispatch("chat.authorize", {
      identity: chatDisclosure.identity,
      requestId: crypto.randomUUID(),
    })) as {
      state: { execution: { actions: { event: WorkflowSessionEvent }[] } };
    };
    const events = decision.state.execution.actions.map(({ event }) => event);
    expect(events.map(({ actionId }) => actionId)).toEqual(previews.slice(-200));
    expect(events.at(-1)).toMatchObject({ stage: "authorization", status: "allowed" });
  } finally {
    await session.close();
  }
});
