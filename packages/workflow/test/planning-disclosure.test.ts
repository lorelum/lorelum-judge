import { describe, expect, test } from "bun:test";
import type { WorkflowPlan } from "@lorelum/judge-protocol";
import type { JsonValue, ModelPort, ModelRequest, ModelResponse } from "@lorelum/judge-runtime";
import { PlanningSession } from "@lorelum/judge-workflow";
import {
  authorize,
  expectReviewedRequest,
  generate,
  inputs,
  modelFor,
  type Prompt,
  proposal,
  required,
  signal,
  sources,
  task,
} from "./planning-fixture.js";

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
      disclosureIdentity: authorize(session, { model, config: { model: "A" } }),
    };
    expect(await session.generate({ ...a, config: { model: "B" } })).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    expect(await session.generate(a)).toMatchObject({ ok: false, error: { kind: "state" } });
    expect(recipients).toEqual([]);
    const draft = await session.generate({ ...a, config: { model: "A" } });
    if (!draft.ok) throw new Error("expected a proposal from model A");
    const { identity, revision } = draft.value;
    expect(session.confirm(identity, revision, "event:confirm").ok).toBe(true);

    const preview = session.previewModelDisclosure(model, "", { model: "B" });
    expect(session.isEligible(identity, revision)).toBe(true);
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("expected authorization for model B");
    expect(session.isEligible(identity, revision)).toBe(false);
    expect(await session.generate({ ...a, config: { model: "B" } })).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    const allowed = await session.generate({
      ...a,
      disclosureIdentity: grant.value,
      config: { model: "B" },
    });
    expect(allowed.ok).toBe(true);
    expect(recipients).toEqual(["A", "B"]);
  });

  test.each(["temperature", "topP", "maxTokens", "seed"])(
    "authorizing a change from explicit %s to the provider default invalidates confirmation",
    async (setting) => {
      const session = new PlanningSession("plan1", inputs);
      const model = modelFor();
      const config = { model: "A", [setting]: 1 };
      const draft = await session.generate({
        model,
        config,
        runId: "run",
        signal,
        disclosureIdentity: authorize(session, { model, config }),
      });
      if (!draft.ok) throw new Error("expected proposal");
      const { identity, revision } = draft.value;
      expect(session.confirm(identity, revision, "event:confirm").ok).toBe(true);
      const eligibilityAtInvalidation: boolean[] = [];
      session.subscribeInvalidation(() => {
        eligibilityAtInvalidation.push(session.isEligible(identity, revision));
      });

      authorize(session, { model, config: { [setting]: 1, model: "A" } });
      const preview = session.previewModelDisclosure(model, "", { model: "A" });
      expect(session.isEligible(identity, revision)).toBe(true);
      expect(eligibilityAtInvalidation).toEqual([]);
      expect(session.authorizeModelDisclosure(model, preview.identity).ok).toBe(true);
      expect(eligibilityAtInvalidation).toEqual([false]);
    },
  );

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
      disclosureIdentity: authorize(session, { model }),
    };
    expect(await session.generate({ ...options, config: { model: "A" } })).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    for (const invalid of [{ config: JSON.parse("null") }, { resolution: JSON.parse("null") }]) {
      expect(await session.generate({ ...options, ...invalid })).toMatchObject({
        ok: false,
        error: { kind: "state" },
      });
    }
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
      disclosureIdentity: authorize(session, { model, config }),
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
    const foreignGrant = authorize(new PlanningSession("plan1", inputs), { model });
    const ungranted = await session.generate({
      model,
      runId: "run",
      signal,
      disclosureIdentity: foreignGrant,
    });
    expect(ungranted).toMatchObject({ ok: false, error: { kind: "state" } });
    const disclosureIdentity = authorize(session, { model });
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
    const current = authorize(session, { model });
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

  test("disclosure previews the exact data and binds authorization to recipient and request", async () => {
    const session = new PlanningSession("plan1", inputs);
    let calls = 0;
    const sent: ModelRequest[] = [];
    const delegate = modelFor();
    const model: ModelPort = {
      async generate(request) {
        calls++;
        sent.push(request);
        return delegate.generate(request);
      },
    };
    const other = modelFor();
    const preview = session.previewModelDisclosure(model);
    expect(preview.request).toEqual({
      id: "plan1",
      revision: 1,
      task,
      sources,
      knownConflicts: [],
      instructions: "",
      config: null,
    });
    expect(session.authorizeModelDisclosure(other, preview.identity).ok).toBe(false);
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("expected authorization");
    expect(
      (
        await session.generate({
          model: other,
          runId: "run",
          signal,
          disclosureIdentity: grant.value,
        })
      ).ok,
    ).toBe(false);
    expect(calls).toBe(0);
    const first = await session.generate({
      model,
      runId: "run",
      signal,
      disclosureIdentity: grant.value,
    });
    if (!first.ok) throw new Error("expected proposal");
    expectReviewedRequest(required(sent[0]), preview);
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      true,
    );
    const stalePlan = await session.generate({
      model,
      runId: "revision",
      signal,
      disclosureIdentity: grant.value,
    });
    expect(stalePlan.ok).toBe(false);
    expect(calls).toBe(1);
    const denied = await session.generate({
      model,
      runId: "revision",
      signal,
      disclosureIdentity: grant.value,
      instructions: "New instructions",
    });
    expect(denied.ok).toBe(false);
    expect(calls).toBe(1);
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(false);
    const revision = session.previewModelDisclosure(model, "New instructions");
    expect(revision.request.previousPlan).toEqual(first.value.plan);
    expect(revision.request.instructions).toBe("New instructions");
    expect(revision.identity).not.toBe(preview.identity);
    const revisedGrant = session.authorizeModelDisclosure(model, revision.identity);
    if (!revisedGrant.ok) throw new Error("expected revision authorization");
    const revised = await session.generate({
      model,
      runId: "revision",
      signal,
      disclosureIdentity: revisedGrant.value,
      instructions: "New instructions",
    });
    expect(revised.ok).toBe(true);
    expect(calls).toBe(2);
    expectReviewedRequest(required(sent[1]), revision);
  });

  test("disclosure rejects changed instructions, configuration, stale previews and revocation", async () => {
    const session = new PlanningSession("plan1", inputs);
    let calls = 0;
    const delegate = modelFor();
    const model: ModelPort = {
      generate(request) {
        calls++;
        return delegate.generate(request);
      },
    };
    const config = { model: "model-a", temperature: 0 };
    const preview = session.previewModelDisclosure(model, "approved", config);
    expect(preview.request.config).toEqual(config);
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("expected authorization");
    expect(
      (
        await session.generate({
          model,
          runId: "run",
          signal,
          disclosureIdentity: grant.value,
          instructions: "changed",
          config,
        })
      ).ok,
    ).toBe(false);
    for (const changed of [
      { ...config, model: "model-b" },
      { ...config, temperature: 1 },
    ]) {
      expect(
        await session.generate({
          model,
          runId: "run",
          signal,
          disclosureIdentity: grant.value,
          instructions: "approved",
          config: changed,
        }),
      ).toMatchObject({ ok: false, error: { kind: "state" } });
    }
    expect(calls).toBe(0);
    const stale = session.previewModelDisclosure(model);
    session.updateInputs({ task, sources: [{ ...required(sources[0]), version: "changed" }] });
    expect(session.authorizeModelDisclosure(model, stale.identity).ok).toBe(false);
    const current = session.previewModelDisclosure(model);
    const currentGrant = session.authorizeModelDisclosure(model, current.identity);
    if (!currentGrant.ok) throw new Error("expected authorization");
    session.revokeModelDisclosure();
    expect(
      (
        await session.generate({
          model,
          runId: "run",
          signal,
          disclosureIdentity: currentGrant.value,
        })
      ).ok,
    ).toBe(false);
    expect(calls).toBe(0);
  });

  test("preview snapshots cannot be changed or authorized after concurrent state changes", async () => {
    const session = new PlanningSession("plan1", inputs);
    const model = modelFor();
    const preview = session.previewModelDisclosure(model, "approved");
    Object.assign(required(preview.request.sources[0]), { content: "tampered" });
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("expected authorization");
    const first = await session.generate({
      model,
      runId: "run",
      signal,
      disclosureIdentity: grant.value,
      instructions: "approved",
    });
    if (!first.ok) throw new Error("expected proposal");
    expect(first.value.plan.sources[0]?.content).toBe("Print JSON");
    const stale = session.previewModelDisclosure(model, "revision");
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      true,
    );
    expect(session.authorizeModelDisclosure(model, stale.identity).ok).toBe(false);
  });

  test("a preview taken during generation cannot authorize after the plan changes", async () => {
    const session = new PlanningSession("plan1", inputs);
    const deferred = Promise.withResolvers<ModelResponse>();
    let response: JsonValue = null;
    const model: ModelPort = {
      generate(request) {
        response = proposal(
          JSON.parse(required(request.messages[1]).content) as Prompt,
        ) as unknown as JsonValue;
        return deferred.promise;
      },
    };
    const pending = generate(session, model);
    const preview = session.previewModelDisclosure(model, "adjustment");
    deferred.resolve({ kind: "structured", value: response });
    expect((await pending).ok).toBe(true);
    expect(session.authorizeModelDisclosure(model, preview.identity).ok).toBe(false);
  });
});
