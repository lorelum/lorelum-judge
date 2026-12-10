import { expect, test } from "bun:test";
import {
  validateWorkflowSessionEvent,
  validateWorkflowSessionEvents,
} from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import { call, createPlan } from "./session-fixtures.js";

test("emits only validated ordered metadata and isolates listeners", async () => {
  const session = new SessionRouter();
  const events: unknown[] = [];
  session.subscribe(() => {
    throw new Error("observer must not interrupt");
  });
  const unsubscribe = session.subscribe((event) => events.push(event));
  const state = await createPlan(session);
  unsubscribe();
  expect(events.length).toBeGreaterThan(0);
  expect(events.every((event) => validateWorkflowSessionEvent(event).ok)).toBe(true);
  expect(validateWorkflowSessionEvents(events).ok).toBe(true);
  expect(JSON.stringify(events)).not.toContain("new text");
  expect(JSON.stringify(events)).not.toContain("Keep it focused");
  const count = events.length;
  await call(session, "planning.reject", {
    identity: state.plan!.identity,
    revision: state.plan!.revision,
  });
  expect(events).toHaveLength(count);
});
