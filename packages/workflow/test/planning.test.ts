import { describe, expect, test } from "bun:test";
import type {
  TaskContract,
  WorkflowDecision,
  WorkflowPlan,
  WorkflowSource,
} from "@lorelum/judge-protocol";
import type { JsonValue, ModelPort, ModelResponse } from "@lorelum/judge-runtime";
import { PlanningSession, planningModelMessages } from "@lorelum/judge-workflow";
import {
  expectReviewedRequest,
  generate,
  generateWithDisclosure,
  inputs,
  modelFor,
  type Prompt,
  proposal,
  required,
  signal,
  sources,
  task,
} from "./planning-fixture.js";

type Conflict = WorkflowPlan["conflicts"][number];
const shape: Conflict = { id: "shape", description: "Which JSON shape?", sourceIds: ["s1"] };
const format: Conflict = {
  id: "format",
  description: "The guide specifies CSV",
  sourceIds: ["s1", "s2"],
};
const guide: WorkflowSource = { ...required(sources[0]), id: "s2", kind: "reference" };
const withGuide = { task, sources: [...sources, guide] };
const withConflicts = (...conflicts: WorkflowPlan["conflicts"]) =>
  modelFor((plan) => ({ ...plan, conflicts }));

async function conflictingDraft() {
  const session = new PlanningSession("plan1", withGuide);
  const first = await generate(session, withConflicts(shape, format));
  if (!first.ok) throw new Error("expected conflicting draft");
  const options = {
    model: modelFor(),
    runId: "resolution",
    signal,
    instructions: "Use a JSON array",
    resolution: {
      schema: "workflow-decision/v1" as const,
      action: "resolve" as const,
      planId: first.value.plan.id,
      revision: first.value.revision,
      planIdentity: first.value.identity,
      conflictIds: [shape.id],
      hostDecisionRef: "private:choose-array",
    } satisfies WorkflowDecision,
  };
  return { session, first: first.value, options };
}

function rejectedResolution(
  session: PlanningSession,
  {
    model,
    instructions,
    resolution,
  }: {
    model: ModelPort;
    instructions: string;
    resolution: WorkflowDecision;
  },
) {
  try {
    session.previewModelDisclosure(model, instructions, undefined, resolution);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.cause;
  }
  throw new Error("Expected resolution preview to fail");
}

describe("planning session", () => {
  test("generates a reviewable proposal without tools or implicit approval", async () => {
    const session = new PlanningSession("plan1", inputs);
    const result = await generate(
      session,
      modelFor((plan, request) => {
        expect(request.tools).toEqual([]);
        expect(request.messages[0]?.role).toBe("system");
        return plan;
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe("draft");
    expect(result.value.plan.task.acceptance[0]?.source.ref).toBe("s1");
    expect(result.value.eligible).toBe(false);
    expect(result.value.operationAuthorized).toBe(false);
    expect(session.isEligible(result.value.identity, result.value.revision)).toBe(false);
    expect(result.value.decision).toBeNull();
    expect(result.value.resolvedBy).toBeNull();
    expect(session.confirm(result.value.identity, result.value.revision, "").ok).toBe(false);
    expect(session.review()?.status).toBe("draft");
    const confirmed = session.confirm(
      result.value.identity,
      result.value.revision,
      "event:confirm",
    );
    if (!confirmed.ok || !confirmed.value.decision) throw new Error("expected host confirmation");
    expect(confirmed.value.decision).toEqual({
      schema: "workflow-decision/v1",
      action: "confirm",
      planId: "plan1",
      planIdentity: result.value.identity,
      revision: result.value.revision,
      hostDecisionRef: "event:confirm",
    });
    confirmed.value.decision.action = "invalidate";
    expect(session.review()?.decision?.action).toBe("confirm");
    expect(session.isEligible(result.value.identity, result.value.revision)).toBe(true);
    expect(session.review()?.operationAuthorized).toBe(false);
  });

  test("adjustment invalidates old confirmation and requires matching identity and revision", async () => {
    const session = new PlanningSession("plan1", inputs);
    const first = await generate(session);
    if (!first.ok) throw new Error("expected proposal");
    session.confirm(first.value.identity, first.value.revision, "event:confirm");
    const second = await generate(
      session,
      modelFor((plan, request) => {
        expect(request.stepIndex).toBe(0);
        return plan;
      }),
      "Use streaming output",
    );
    if (!second.ok) throw new Error("expected revised proposal");
    expect(second.value.revision).toBe(first.value.revision + 1);
    expect(second.value.decision).toBeNull();
    expect(second.value.identity).not.toBe(first.value.identity);
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(false);
    expect(session.confirm(first.value.identity, second.value.revision, "event:confirm").ok).toBe(
      false,
    );
    expect(session.confirm(second.value.identity, first.value.revision, "event:confirm").ok).toBe(
      false,
    );
    expect(session.confirm(second.value.identity, second.value.revision, "event:confirm").ok).toBe(
      true,
    );
  });

  test("updates to sources preserve the reviewed plan but invalidate confirmation", async () => {
    const session = new PlanningSession("plan1", inputs);
    const first = await generate(session);
    if (!first.ok) throw new Error("expected proposal");
    session.confirm(first.value.identity, first.value.revision, "event:confirm");
    expect(session.updateInputs(inputs).ok).toBe(true);
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(true);
    const updated = {
      task,
      sources: [
        ...sources,
        {
          id: "s2",
          kind: "reference" as const,
          locator: "doc:2",
          version: "1",
          content: "Conflicting information",
          status: "available" as const,
        },
      ],
    };
    expect(session.updateInputs(updated).ok).toBe(true);
    expect(session.review()?.status).toBe("invalidated");
    expect(session.review()?.plan).toEqual(first.value.plan);
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      false,
    );
    const revised = await generate(session, withConflicts(format));
    if (!revised.ok) throw new Error("expected conflicting proposal");
    expect(revised.value.plan.conflicts).toHaveLength(1);
    expect(
      session.confirm(revised.value.identity, revised.value.revision, "event:confirm").ok,
    ).toBe(false);
  });

  test("session carries omitted conflicts and appends only newly proposed conflicts", async () => {
    const { session } = await conflictingDraft();
    const ordering: Conflict = { id: "order", description: "Which sort order?", sourceIds: ["s1"] };
    const next = await generate(
      session,
      modelFor((plan, request) => {
        expect(JSON.parse(required(request.messages[1]).content).knownConflicts).toEqual([
          shape,
          format,
        ]);
        return { ...plan, conflicts: [ordering] };
      }),
    );
    if (!next.ok) throw new Error("expected revised draft");
    expect(next.value.plan.conflicts).toEqual([shape, format, ordering]);
  });

  test("model cannot restate or rewrite a previous ID, even one selected for resolution", async () => {
    const { session, first, options } = await conflictingDraft();
    const rewritten = { ...shape, description: "Changed" };
    for (const model of [withConflicts(shape), withConflicts(rewritten)]) {
      expect(await generate(session, model)).toMatchObject({
        ok: false,
        error: { kind: "response" },
      });
      expect(await generateWithDisclosure(session, { ...options, model })).toMatchObject({
        ok: false,
        error: { kind: "response" },
      });
      expect(session.review()?.identity).toBe(first.identity);
    }
  });

  test("partial resolution records the host decision but keeps other conflicts blocking confirmation", async () => {
    const { session, first, options } = await conflictingDraft();
    let calls = 0;
    const model = modelFor((plan, request) => {
      calls++;
      expectReviewedRequest(request, preview);
      expect(JSON.stringify(request)).not.toContain(options.resolution.hostDecisionRef);
      return plan;
    });
    const preview = session.previewModelDisclosure(
      model,
      options.instructions,
      undefined,
      options.resolution,
    );
    expect(preview.request.previousPlan).toEqual(first.plan);
    expect(preview.request.selectedConflicts).toBeUndefined();
    expect(preview.request.knownConflicts).toEqual([format]);
    expect(preview.request.resolution).toEqual({
      planIdentity: options.resolution.planIdentity,
      conflictIds: [shape.id],
    });
    expect(JSON.stringify(preview)).not.toContain(options.resolution.hostDecisionRef);
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("expected resolution authorization");
    const approved = { ...options, model, disclosureIdentity: grant.value };
    for (const changed of [
      { hostDecisionRef: "event:other" },
      { conflictIds: [format.id] as [string] },
    ]) {
      expect(
        await session.generate({ ...approved, resolution: { ...options.resolution, ...changed } }),
      ).toMatchObject({ ok: false, error: { kind: "state" } });
    }
    expect(calls).toBe(0);
    const next = await session.generate(approved);
    if (!next.ok) throw new Error("expected partially resolved draft");
    expect(next.value.status).toBe("draft");
    expect(next.value.resolvedBy).toEqual(options.resolution);
    expect(next.value.decision).toBeNull();
    expect(next.value.plan.steps[0]?.description).toBe(options.instructions);
    expect(next.value.plan.conflicts).toEqual([format]);
    expect(session.confirm(next.value.identity, next.value.revision, "event:confirm").ok).toBe(
      false,
    );

    const resolution = {
      ...options.resolution,
      planIdentity: next.value.identity,
      revision: next.value.revision,
      conflictIds: [format.id],
      hostDecisionRef: "private:choose-json",
    } satisfies WorkflowDecision;
    const last = await generateWithDisclosure(session, {
      ...options,
      instructions: "Follow the user request for JSON",
      resolution,
    });
    if (!last.ok) throw new Error("expected resolved draft");
    expect(last.value.status).toBe("draft");
    expect(last.value.resolvedBy).toEqual(resolution);
    expect(last.value.decision).toBeNull();
    expect(last.value.plan.conflicts).toEqual([]);
    expect(last.value.eligible).toBe(false);
    expect(session.confirm(last.value.identity, last.value.revision, "event:confirm").ok).toBe(
      true,
    );
  });

  test("stale reviews retain the parent's resolution and the child's confirmation until regeneration", async () => {
    const { session, options } = await conflictingDraft();
    const resolution = {
      ...options.resolution,
      conflictIds: [shape.id, format.id],
    } satisfies WorkflowDecision;
    const child = await generateWithDisclosure(session, { ...options, resolution });
    if (!child.ok) throw new Error("expected resolved child");
    expect(child.value).toMatchObject({
      status: "draft",
      resolvedBy: resolution,
      decision: null,
      eligible: false,
    });

    const { identity, revision } = child.value;
    const confirmation = {
      schema: "workflow-decision/v1",
      action: "confirm",
      planId: child.value.plan.id,
      planIdentity: identity,
      revision,
      hostDecisionRef: "event:confirm",
    } satisfies WorkflowDecision;
    const confirmed = session.confirm(identity, revision, confirmation.hostDecisionRef);
    if (!confirmed.ok) throw new Error("expected confirmed child");
    expect(confirmed.value).toMatchObject({
      status: "confirmed",
      resolvedBy: resolution,
      decision: confirmation,
      eligible: true,
    });

    expect(session.updateInputs(inputs).ok).toBe(true);
    const stale = session.review();
    expect(stale).toMatchObject({
      status: "invalidated",
      identity,
      revision,
      resolvedBy: resolution,
      decision: confirmation,
      eligible: false,
    });
    expect(session.isEligible(identity, revision)).toBe(false);
    if (!stale?.resolvedBy?.conflictIds || !stale.decision) {
      throw new Error("expected both decision records");
    }
    stale.resolvedBy.conflictIds[0] = "changed";
    stale.decision.hostDecisionRef = "changed";
    expect(session.review()).toMatchObject({
      resolvedBy: { ...resolution, conflictIds: [shape.id, format.id] },
      decision: confirmation,
    });

    const regenerated = await generate(session);
    if (!regenerated.ok) throw new Error("expected regenerated draft");
    expect(regenerated.value).toMatchObject({
      revision: revision + 1,
      status: "draft",
      resolvedBy: null,
      decision: null,
      eligible: false,
    });
  });

  test("removing a source drops only conflicts citing it", async () => {
    const { session } = await conflictingDraft();
    expect(session.updateInputs(inputs).ok).toBe(true);
    const next = await generate(
      session,
      modelFor((plan, request) => {
        const prompt = JSON.parse(required(request.messages[1]).content);
        expect(prompt.sources).toEqual(inputs.sources);
        expect(prompt.previousPlan).toBeUndefined();
        expect(prompt.selectedConflicts).toBeUndefined();
        expect(prompt.knownConflicts).toEqual([shape]);
        return plan;
      }),
    );
    if (!next.ok) throw new Error("expected draft with remaining source");
    expect(next.value.plan.conflicts).toEqual([shape]);
  });

  test("a carried conflict retains withdrawn evidence only in the host review", async () => {
    const quote = "withdrawn guide text";
    const conflict = { ...format, description: quote };
    const session = new PlanningSession("plan1", {
      task,
      sources: [...sources, { ...guide, content: quote }],
    });
    const first = await generate(session, withConflicts(conflict));
    if (!first.ok) throw new Error("expected a conflicting draft");
    expect(
      session.updateInputs({
        task,
        sources: [...sources, { ...guide, content: "", status: "unavailable" }],
      }).ok,
    ).toBe(true);
    const safe = modelFor((plan, request) => {
      expect(JSON.stringify(request.messages)).not.toContain(quote);
      return plan;
    });
    for (let round = 0; round < 2; round++) {
      const preview = session.previewModelDisclosure(safe);
      expect(JSON.stringify(preview.request)).not.toContain(quote);
      expect(JSON.stringify(planningModelMessages(preview.request))).not.toContain(quote);
      const grant = session.authorizeModelDisclosure(safe, preview.identity);
      if (!grant.ok) throw new Error("expected disclosure authorization");
      const next = await session.generate({
        model: safe,
        signal,
        runId: "revise",
        disclosureIdentity: grant.value,
      });
      if (!next.ok) throw new Error("expected a revised draft");
      expect(next.value.plan.conflicts).toEqual([conflict]);
      expect(session.confirm(next.value.identity, next.value.revision, "event:confirm").ok).toBe(
        false,
      );
    }
  });

  test("a changed source stales only resolutions of conflicts citing it", async () => {
    const { session, options } = await conflictingDraft();
    const updated = { task, sources: [...sources, { ...guide, version: "2" }] };
    expect(session.updateInputs(updated).ok).toBe(true);
    expect(
      rejectedResolution(session, {
        ...options,
        resolution: { ...options.resolution, conflictIds: [format.id] },
      }),
    ).toMatchObject({ kind: "state" });
    const next = await generateWithDisclosure(session, {
      ...options,
      model: modelFor((plan, request) => {
        const prompt = JSON.parse(required(request.messages[1]).content);
        expect(prompt.previousPlan).toBeUndefined();
        expect(prompt.selectedConflicts).toEqual([shape]);
        return plan;
      }),
    });
    if (!next.ok) throw new Error("unrelated source change must not stale the selection");
    expect(next.value.plan.conflicts).toEqual([format]);
    expect(next.value.resolvedBy).toEqual(options.resolution);
    expect(next.value.decision).toBeNull();
    expect(session.updateInputs(withGuide).ok).toBe(true);
    expect(session.review()).toMatchObject({
      status: "invalidated",
      resolvedBy: options.resolution,
      decision: null,
    });
  });

  test("resolution requires the displayed identity, a valid selection and an explicit host decision", async () => {
    const { session, first, options } = await conflictingDraft();
    const revision = await generate(session);
    if (!revision.ok) throw new Error("expected revised draft");
    const resolution = {
      ...options.resolution,
      planIdentity: revision.value.identity,
      revision: revision.value.revision,
    };
    for (const stale of [
      { ...resolution, planIdentity: first.identity },
      { ...resolution, revision: first.revision },
      { ...resolution, planId: "another-plan" },
    ]) {
      expect(rejectedResolution(session, { ...options, resolution: stale })).toMatchObject({
        kind: "state",
      });
    }
    for (const invalid of [
      { resolution: { ...resolution, action: "confirm" as const } },
      { resolution: { ...resolution, conflictIds: JSON.parse("[]") } },
      { resolution: { ...resolution, conflictIds: [shape.id, shape.id] } },
      { resolution: { ...resolution, conflictIds: [shape.id, "unknown"] } },
      { resolution: { ...resolution, hostDecisionRef: "  " } },
      { resolution, instructions: "  " },
    ] satisfies Array<{ resolution: WorkflowDecision; instructions?: string }>) {
      expect(rejectedResolution(session, { ...options, ...invalid })).toMatchObject({
        kind: "input",
        issues: expect.arrayContaining([expect.objectContaining({ path: expect.any(String) })]),
      });
      expect(session.review()?.identity).toBe(revision.value.identity);
    }
    const changed = { ...withGuide, task: { ...task, text: "Updated task" } };
    expect(session.updateInputs(changed).ok).toBe(true);
    expect(rejectedResolution(session, { ...options, resolution })).toMatchObject({
      kind: "state",
    });
  });

  test("revocation and premise invalidation block eligibility", async () => {
    const session = new PlanningSession("plan1", inputs);
    const first = await generate(session);
    if (!first.ok) throw new Error("expected proposal");
    session.confirm(first.value.identity, first.value.revision, "event:confirm");
    expect(session.revoke("event:revoke").ok).toBe(true);
    expect(session.review()?.decision).toMatchObject({
      action: "revoke",
      hostDecisionRef: "event:revoke",
      planIdentity: first.value.identity,
    });
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(false);
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      false,
    );
    const second = await generate(session);
    if (!second.ok) throw new Error("expected proposal");
    session.confirm(second.value.identity, second.value.revision, "event:confirm");
    expect(session.invalidate("event:invalidate").ok).toBe(true);
    expect(session.review()?.decision).toMatchObject({
      action: "invalidate",
      hostDecisionRef: "event:invalidate",
      planIdentity: second.value.identity,
    });
    expect(session.review()?.status).toBe("invalidated");
    expect(session.isEligible(second.value.identity, second.value.revision)).toBe(false);
  });

  test("invalid host task references and malformed sources fail at the input boundary", async () => {
    const original = required(sources[0]);
    const externalTask: TaskContract = {
      ...task,
      acceptance: [
        { id: "a1", text: "Print JSON", source: { origin: "decision", ref: "decision-8" } },
      ],
    };
    const decisionSource: WorkflowSource = {
      ...original,
      kind: "authority",
      id: "decision-8",
      locator: "decisions/8",
    };
    const valid = { task: externalTask, sources: [decisionSource] };
    const session = new PlanningSession("plan1", valid);
    for (const invalid of [
      { task: externalTask, sources },
      { task, sources: [original, original] },
      { task, sources: [{ ...original, content: "" }] },
      { task, sources: [{ ...original, kind: "unknown" } as unknown as WorkflowSource] },
    ]) {
      const draft = await generate(session);
      if (!draft.ok) throw new Error("valid host decision should produce a draft");
      const confirmed = session.confirm(
        draft.value.identity,
        draft.value.revision,
        "event:confirm",
      );
      if (!confirmed.ok || !confirmed.value.decision) throw new Error("expected host confirmation");
      expect(() => new PlanningSession("plan2", invalid)).toThrow();
      expect(session.updateInputs(invalid)).toMatchObject({ ok: false, error: { kind: "input" } });
      expect(session.review()).toMatchObject({
        eligible: false,
        status: "invalidated",
        decision: confirmed.value.decision,
      });
    }
  });

  test("models propose traceable criteria from host task metadata and revise them only as drafts", async () => {
    const { schema, id, taskClass, text } = task;
    const session = new PlanningSession("plan1", {
      task: { schema, id, taskClass, text },
      sources,
    });
    const candidateModel = modelFor((plan) => ({ ...plan, task }));
    const first = await generate(session, candidateModel);
    if (!first.ok) throw new Error("expected candidate proposal");
    expect(first.value.acceptanceProposed).toBe(true);
    expect(first.value.plan.task.acceptance[0]?.source.ref).toBe("s1");
    expect(session.confirm(first.value.identity, first.value.revision, "event:confirm").ok).toBe(
      true,
    );
    const revised = await generate(
      session,
      modelFor((plan) => ({
        ...plan,
        task: { ...task, acceptance: [{ ...task.acceptance[0], text: "Print formatted JSON" }] },
      })),
      "Require formatted output",
    );
    if (!revised.ok) throw new Error("expected revised candidate");
    expect(revised.value.acceptanceProposed).toBe(true);
    expect(revised.value.plan.task.acceptance[0]?.text).toBe("Print formatted JSON");
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(false);
    expect(
      session.confirm(revised.value.identity, revised.value.revision, "event:confirm").ok,
    ).toBe(true);
  });

  test("candidate criteria cannot invent sources or mislabel reference material as user instruction", async () => {
    const { schema, id, taskClass, text } = task;
    const reference: WorkflowSource = { ...required(sources[0]), kind: "reference" };
    const session = new PlanningSession("plan1", {
      task: { schema, id, taskClass, text },
      sources: [reference],
    });
    const policy = {
      ...task,
      acceptance: [{ id: "a1", text: "Print JSON", source: { origin: "policy", ref: "s1" } }],
    };
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, task: policy })),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, task })),
        )
      ).ok,
    ).toBe(false);
    const missingSource = {
      ...task,
      acceptance: [{ ...task.acceptance[0], source: { origin: "contract", ref: "invented" } }],
    };
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, task: missingSource })),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({
            ...plan,
            task: {
              ...task,
              acceptance: [{ ...task.acceptance[0], source: { origin: "contract", ref: "s1" } }],
            },
            sources: [...plan.sources, sources[0]],
          })),
        )
      ).ok,
    ).toBe(false);
  });

  test("model errors, malformed responses, tool calls and invalid references fail honestly", async () => {
    const session = new PlanningSession("plan1", inputs);
    const first = await generate(session);
    if (!first.ok) throw new Error("expected proposal");
    session.confirm(first.value.identity, first.value.revision, "event:confirm");
    const error = new Error("provider failure");
    expect(
      await generate(session, {
        async generate() {
          throw error;
        },
      }),
    ).toEqual({ ok: false, error: { kind: "model", error } });
    expect(session.isEligible(first.value.identity, first.value.revision)).toBe(false);
    expect(session.confirm(first.value.identity, first.value.revision, "event:retry").ok).toBe(
      false,
    );
    expect(
      (
        await generate(session, {
          async generate() {
            return { kind: "message", content: "not JSON" };
          },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(session, {
          async generate() {
            return { kind: "tool_calls", calls: [] };
          },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, checks: [] })),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, task: { ...plan.task, text: "changed" } })),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, sources: [{ ...plan.sources[0], content: "invented" }] })),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await generate(
          session,
          modelFor((plan) => ({ ...plan, approved: true })),
        )
      ).ok,
    ).toBe(false);
  });

  test("unreadable model envelopes return response errors", async () => {
    const session = new PlanningSession("plan1", inputs);
    for (const key of ["kind", "value"]) {
      const response = Object.defineProperty({ kind: "structured", value: null }, key, {
        get() {
          throw new Error("adapter could not decode the response");
        },
      }) as ModelResponse;
      expect(
        await generate(session, {
          async generate() {
            return response;
          },
        }),
      ).toMatchObject({
        ok: false,
        error: { kind: "response" },
      });
    }
  });

  test("accepts valid JSON message proposals", async () => {
    const session = new PlanningSession("plan1", inputs);
    const model: ModelPort = {
      async generate(request) {
        const prompt = JSON.parse(required(request.messages[1]).content) as Prompt;
        return { kind: "message", content: JSON.stringify(proposal(prompt)) };
      },
    };
    const result = await generate(session, model);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.acceptanceProposed).toBe(false);
  });

  test("review snapshots and caller-owned inputs cannot mutate the session", async () => {
    const mutable = structuredClone(inputs);
    const session = new PlanningSession("plan1", mutable);
    Object.assign(required(mutable.sources[0]), { content: "tampered" });
    const result = await generate(session);
    if (!result.ok) throw new Error("expected proposal");
    expect(result.value.plan.sources[0]?.content).toBe("Print JSON");
    Object.assign(required(result.value.plan.sources[0]), { content: "tampered" });
    expect(session.review()?.plan.sources[0]?.content).toBe("Print JSON");
    expect(session.confirm(result.value.identity, result.value.revision, "event:confirm").ok).toBe(
      true,
    );
  });

  test("a late model response cannot overwrite changed premises", async () => {
    const session = new PlanningSession("plan1", inputs);
    const deferred = Promise.withResolvers<ModelResponse>();
    let proposed: JsonValue = null;
    const model: ModelPort = {
      generate(request) {
        const prompt = JSON.parse(required(request.messages[1]).content) as Prompt;
        proposed = proposal(prompt) as unknown as JsonValue;
        return deferred.promise;
      },
    };
    const pending = generate(session, model);
    session.updateInputs({ task, sources: [{ ...required(sources[0]), version: "2" }] });
    deferred.resolve({ kind: "structured", value: proposed });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(session.review()).toBeNull();
  });

  test("a reentrant model response cannot approve stale premises", async () => {
    const session = new PlanningSession("plan1", inputs);
    const model = modelFor((plan) => {
      Object.defineProperty(plan, "goal", {
        enumerable: true,
        get() {
          session.updateInputs({ task, sources: [{ ...required(sources[0]), version: "2" }] });
          return "Add JSON output";
        },
      });
      return plan;
    });
    const result = await generate(session, model);
    expect(result.ok).toBe(false);
    expect(session.review()).toBeNull();
  });

  test("cancellation while reading a model response cannot publish a plan", async () => {
    const session = new PlanningSession("plan1", inputs);
    const controller = new AbortController();
    const model = modelFor((plan) => {
      Object.defineProperty(plan, "goal", {
        enumerable: true,
        get() {
          controller.abort();
          return "Add JSON output";
        },
      });
      return plan;
    });
    const result = await generateWithDisclosure(session, {
      model,
      runId: "run",
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    expect(session.review()).toBeNull();
  });
});
