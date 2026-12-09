import { expect, test } from "bun:test";
import { ApprovalModel } from "../src/approval.js";

const config = { model: "test-model" };
const recipient = "https://example.invalid/v1/chat/completions";

test("each model request requires its own approval for the displayed payload", async () => {
  const controller = new AbortController();
  const sent: unknown[] = [];
  const gate = new ApprovalModel(
    {
      async generate({ messages, config }) {
        sent.push({ messages, config });
        return { kind: "message", content: "approved" };
      },
    },
    recipient,
    config,
    controller.signal,
    () => {},
    () => false,
  );
  const message = { role: "user" as const, content: "original" };
  const request = {
    runId: "task",
    stepIndex: 0,
    signal: new AbortController().signal,
    messages: [message],
    tools: [],
    config: { model: "different-model" },
  };
  const first = gate.generate(request);
  const preview = gate.preview;
  if (!preview) throw new Error("missing preview");
  message.content = "edited after preview";
  expect(sent).toEqual([]);
  expect(gate.approve(preview.id)).toBe(true);
  await first;
  expect(sent).toEqual([{ messages: [{ role: "user", content: "original" }], config }]);

  const second = gate.generate(request);
  const next = gate.preview;
  if (!next) throw new Error("missing second preview");
  expect(gate.approve(preview.id)).toBe(false);
  expect(gate.approve(next.id)).toBe(true);
  controller.abort();
  await expect(second).rejects.toThrow();
  expect(sent).toHaveLength(1);
});
