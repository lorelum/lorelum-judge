import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { withAttemptBoundary } from "../src/index.js";

test("a synchronously cancelled attempt observes the adapter's later rejection", async () => {
  const controller = new AbortController();
  const started = (async () => {
    controller.abort();
    await Promise.resolve();
    throw new Error("adapter stopped");
  })();

  await expect(withAttemptBoundary(started, controller.signal)).rejects.toMatchObject({
    kind: "cancelled",
  });
  // Leave the adapter's promise to the boundary so the runner catches an unhandled rejection.
  await setImmediate();
});
