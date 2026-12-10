import { expect, test } from "bun:test";
import { SessionRouter } from "../src/session.js";
import { call, connectionTestMessages, required, success } from "./session-fixtures.js";

test("recent action history evicts old previews and updates the current decision in place", async () => {
  const session = new SessionRouter({
    configuredModel: { endpoint: "http://localhost:1234/v1", config: { model: "local" } },
  });
  try {
    success(await call(session, "model.configured", {}));
    const previews: string[] = [];
    session.subscribe(({ stage, actionId }) => {
      if (stage === "proposed" && actionId) previews.push(actionId);
    });
    for (let i = 0; i < 205; i++) {
      success(await call(session, "chat.preview", { messages: connectionTestMessages }));
    }
    expect(previews).toHaveLength(205);
    const disclosure = required(session.snapshot().chatDisclosure, "current chat preview");
    const decision = success(
      await call(session, "chat.authorize", {
        identity: disclosure.identity,
        requestId: crypto.randomUUID(),
      }),
    );
    const events = decision.execution.actions.map(({ event }) => event);
    expect(events.map(({ actionId }) => actionId)).toEqual(previews.slice(-200));
    expect(events.at(-1)).toMatchObject({ stage: "authorization", status: "allowed" });
  } finally {
    await session.close();
  }
});
