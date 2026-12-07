import { describe, expect, test } from "bun:test";
import type { WorkflowPlan } from "@lorelum/judge-protocol";
import type { ModelPort, ModelRequest } from "@lorelum/judge-runtime";
import { PlanningSession } from "@lorelum/judge-workflow";
import { generate, inputs, modelFor, required, signal, sources, task } from "./planning-fixture.js";

describe("planning disclosure", () => {
  test("invalidation notifies synchronously, isolates failures, and supports unsubscribe", async () => {
    const session = new PlanningSession("plan1", inputs);
    const first = await generate(session);
    if (!first.ok) throw new Error("expected proposal");
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      true,
    );
    const seen: boolean[] = [];
    session.subscribeInvalidation(() => {
      throw new Error("listener failure");
    });
    const unsubscribe = session.subscribeInvalidation(() => {
      seen.push(session.isEligible(first.value.identity, first.value.revision));
    });
    expect(session.revoke("event:revoke").ok).toBe(true);
    expect(seen).toEqual([false]);
    unsubscribe();
    expect(session.invalidate("event:invalidate").ok).toBe(true);
    expect(seen).toEqual([false]);
  });

  test("reentrant invalidation cannot start a stale model request", async () => {
    const session = new PlanningSession("plan1", inputs);
    const delegate = modelFor();
    let calls = 0;
    const model: ModelPort = {
      async generate(request) {
        calls++;
        return delegate.generate(request);
      },
    };
    const first = await generate(session, model);
    if (!first.ok) throw new Error("expected proposal");
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      true,
    );
    calls = 0;
    const unsubscribe = session.subscribeInvalidation(() => {
      unsubscribe();
      session.updateInputs({ task, sources: [{ ...required(sources[0]), version: "changed" }] });
    });
    const result = await generate(session, model);
    expect(result.ok).toBe(false);
    expect(calls).toBe(0);
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(false);
  });

  test("revoking disclosure aborts an in-flight request and discards its late proposal", async () => {
    const session = new PlanningSession("plan1", inputs);
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const delegate = modelFor();
    const model: ModelPort = {
      async generate(request) {
        started.resolve(request.signal);
        await finish.promise;
        return delegate.generate(request);
      },
    };
    const pending = generate(session, model);
    const modelSignal = await started.promise;
    expect(modelSignal.aborted).toBe(false);
    session.revokeModelDisclosure();
    expect(modelSignal.aborted).toBe(true);
    finish.resolve();
    expect(await pending).toMatchObject({ ok: false, error: { kind: "state" } });
    expect(session.review()).toBeNull();
  });

  test("a grant selects one named model on a shared port", async () => {
    const session = new PlanningSession("plan1", inputs);
    const recipients: (string | undefined)[] = [];
    const model = modelFor((plan, request) => {
      recipients.push(request.config?.model);
      return plan;
    });
    const a = {
      model,
      runId: "run",
      signal,
      disclosureIdentity: session.grantModelDisclosure(model, "A"),
    };
    expect(await session.generate({ ...a, config: { model: "B" } })).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    expect(await session.generate(a)).toMatchObject({ ok: false, error: { kind: "state" } });
    expect(recipients).toEqual([]);
    expect((await session.generate({ ...a, config: { model: "A" } })).ok).toBe(true);

    const b = session.grantModelDisclosure(model, "B");
    expect(await session.generate({ ...a, config: { model: "B" } })).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    const allowed = await session.generate({ ...a, disclosureIdentity: b, config: { model: "B" } });
    expect(allowed.ok).toBe(true);
    expect(recipients).toEqual(["A", "B"]);
  });

  test("the port default grant only dispatches requests with config omitted", async () => {
    const session = new PlanningSession("plan1", inputs);
    const requests: ModelRequest[] = [];
    const model = modelFor((plan, request) => {
      requests.push(request);
      return plan;
    });
    const options = {
      model,
      runId: "run",
      signal,
      disclosureIdentity: session.grantModelDisclosure(model),
    };
    expect(await session.generate({ ...options, config: { model: "A" } })).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    expect((await session.generate(options)).ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(required(requests[0])).not.toHaveProperty("config");
  });

  test("a pending port call keeps the authorized configuration", async () => {
    const session = new PlanningSession("plan1", inputs);
    const release = Promise.withResolvers<void>();
    const recipients: (string | undefined)[] = [];
    const delegate = modelFor((plan, request) => {
      recipients.push(request.config?.model);
      return plan;
    });
    const model: ModelPort = {
      async generate(request) {
        await release.promise;
        return delegate.generate(request);
      },
    };
    const config = { model: "A" };
    const pending = session.generate({
      model,
      config,
      runId: "run",
      signal,
      disclosureIdentity: session.grantModelDisclosure(model, config.model),
    });
    config.model = "B";
    release.resolve();
    expect((await pending).ok).toBe(true);
    expect(recipients).toEqual(["A"]);
  });

  test("planning disclosure is explicitly granted to the current model and premises", async () => {
    const session = new PlanningSession("plan1", inputs);
    let calls = 0;
    const observe = (plan: WorkflowPlan) => {
      calls++;
      return plan;
    };
    const model = modelFor(observe);
    const other = modelFor(observe);
    const foreignGrant = new PlanningSession("plan2", inputs).grantModelDisclosure(model);
    const ungranted = await session.generate({
      model,
      runId: "run",
      signal,
      disclosureIdentity: foreignGrant,
    });
    expect(ungranted).toMatchObject({ ok: false, error: { kind: "state" } });
    const disclosureIdentity = session.grantModelDisclosure(model);
    const denied = await session.generate({
      model: other,
      runId: "run",
      signal,
      disclosureIdentity,
    });
    expect(denied).toMatchObject({ ok: false, error: { kind: "state" } });
    expect(calls).toBe(0);
    session.updateInputs({ task, sources: [{ ...required(sources[0]), version: "changed" }] });
    const stale = await session.generate({ model, runId: "run", signal, disclosureIdentity });
    expect(stale).toMatchObject({ ok: false, error: { kind: "state" } });
    const current = session.grantModelDisclosure(model);
    session.revokeModelDisclosure();
    const revoked = await session.generate({
      model,
      runId: "run",
      signal,
      disclosureIdentity: current,
    });
    expect(revoked).toMatchObject({ ok: false, error: { kind: "state" } });
    expect(calls).toBe(0);
  });
});
