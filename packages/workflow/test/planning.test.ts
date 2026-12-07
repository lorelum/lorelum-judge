import { describe, expect, test } from "bun:test";
import type { TaskContract, WorkflowPlan, WorkflowSource } from "@lorelum/judge-protocol";
import type { JsonValue, ModelPort, ModelRequest, ModelResponse } from "@lorelum/judge-runtime";
import { type PlanningInputs, PlanningSession } from "../src/index.js";

const task: TaskContract = {
  schema: "lorelum.judge.task-contract/v1",
  id: "task-1",
  taskClass: "cli",
  text: "Add JSON output",
  acceptance: [{ id: "a1", text: "Print JSON", source: { origin: "user" as const, ref: "s1" } }],
};
const sources: WorkflowSource[] = [
  {
    id: "s1",
    kind: "user",
    locator: "request:1",
    version: "1",
    content: "Print JSON",
    status: "available",
  },
];
const inputs: PlanningInputs = { task, sources };
const signal = new AbortController().signal;

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture value");
  return value;
}

type Prompt = {
  id: string;
  revision: number;
  task: typeof task;
  sources: WorkflowSource[];
  instructions: string;
};
function proposal(prompt: Prompt): WorkflowPlan {
  return {
    schema: "workflow-plan/v1",
    id: prompt.id,
    revision: prompt.revision,
    task: prompt.task,
    sources: prompt.sources,
    goal: "Add JSON output",
    scope: ["CLI output"],
    steps: [
      {
        id: "step1",
        description: prompt.instructions || "Implement output",
        acceptanceIds: ["a1"],
      },
    ],
    checks: [{ id: "check1", description: "Check output", acceptanceIds: ["a1"] }],
    nonGoals: ["Deployment"],
    missing: [],
    conflicts: [],
  };
}
function modelFor(
  change: (plan: WorkflowPlan, request: ModelRequest) => unknown = (plan) => plan,
): ModelPort {
  return {
    async generate(request) {
      const prompt = JSON.parse(required(request.messages[1]).content) as Prompt;
      return { kind: "structured", value: change(proposal(prompt), request) as JsonValue };
    },
  };
}
function generate(session: PlanningSession, model = modelFor(), instructions?: string) {
  return session.generate({
    model,
    runId: "run",
    signal,
    ...(instructions === undefined ? {} : { instructions }),
  });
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
    const revised = await generate(
      session,
      modelFor((plan) => ({
        ...plan,
        conflicts: [{ description: "Different requirements", sourceIds: ["s1", "s2"] }],
      })),
    );
    if (!revised.ok) throw new Error("expected conflicting proposal");
    expect(revised.value.plan.conflicts).toHaveLength(1);
    expect(
      session.confirm(revised.value.identity, revised.value.revision, "event:confirm").ok,
    ).toBe(false);
    expect((await generate(session, modelFor(), "Shorten the steps")).ok).toBe(false);
    expect(session.review()?.plan.conflicts).toEqual(revised.value.plan.conflicts);
    const options = {
      model: modelFor(),
      runId: "resolution",
      signal,
      instructions: "Use the JSON requirement from s1",
    };
    expect(
      (await session.generate({ ...options, resolvedConflictsOf: first.value.identity })).ok,
    ).toBe(false);
    const unapplied = await session.generate({
      ...options,
      resolvedConflictsOf: revised.value.identity,
      model: modelFor((plan) => ({ ...plan, conflicts: revised.value.plan.conflicts })),
    });
    expect(unapplied).toMatchObject({ ok: false, error: { kind: "state" } });
    let reads = 0;
    const resolved = await session.generate({
      ...options,
      model: modelFor((plan, request) => {
        const prompt = JSON.parse(required(request.messages[1]).content);
        if (prompt.resolvedConflictsOf !== revised.value.identity)
          throw new Error("Missing displayed plan identity");
        return plan;
      }),
      resolvedConflictsOf: revised.value.identity,
      get instructions() {
        return ++reads === 1 ? options.instructions : "";
      },
    });
    if (!resolved.ok)
      throw new Error("expected a revised draft after explicit conflict resolution");
    expect(resolved.value.plan.steps[0]?.description).toBe(options.instructions);
    expect(resolved.value.plan.conflicts).toEqual([]);
    expect(resolved.value.eligible).toBe(false);
    expect(
      session.confirm(resolved.value.identity, resolved.value.revision, "event:resolved-confirm")
        .ok,
    ).toBe(true);
  });

  test("revisions retain the exact conflict while its cited sources remain in the manifest", async () => {
    const extra: WorkflowSource = { ...required(sources[0]), id: "s2", kind: "reference" };
    const session = new PlanningSession("plan1", { task, sources: [...sources, extra] });
    const retained = { description: "Which JSON shape?", sourceIds: ["s1"] };
    const removed = { description: "The guide specifies CSV", sourceIds: ["s1", "s2"] };
    const withConflicts = (conflicts: WorkflowPlan["conflicts"]) =>
      modelFor((plan) => ({ ...plan, conflicts }));
    const original = await generate(session, withConflicts([retained, removed]));
    if (!original.ok) throw new Error("expected a conflicting draft");
    expect(
      await generate(
        session,
        withConflicts([{ ...retained, description: "Which JSON format?" }, removed]),
      ),
    ).toMatchObject({ ok: false, error: { kind: "state" } });
    expect(session.review()?.identity).toBe(original.value.identity);
    const updatedTask = {
      ...task,
      acceptance: [{ ...required(task.acceptance[0]), text: "Print a JSON array" }],
    };
    for (const changed of [
      { task, sources: [...sources, { ...extra, version: "2" }] },
      { task: updatedTask, sources: [...sources, extra] },
    ]) {
      expect(session.updateInputs(changed).ok).toBe(true);
      expect(
        await session.generate({
          model: withConflicts([]),
          runId: "old-resolution",
          signal,
          resolvedConflictsOf: original.value.identity,
          instructions: "Use JSON",
        }),
      ).toMatchObject({ ok: false, error: { kind: "state" } });
    }
    expect(session.updateInputs(inputs).ok).toBe(true);
    expect(await generate(session, withConflicts([]))).toMatchObject({
      ok: false,
      error: { kind: "state" },
    });
    const next = await generate(session, withConflicts([retained]));
    if (!next.ok) throw new Error("expected a draft based on the remaining source");
    expect(next.value.plan.conflicts).toEqual([retained]);
    expect(next.value.decision).toBeNull();
    expect(session.confirm(next.value.identity, next.value.revision, "event:confirm").ok).toBe(
      false,
    );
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
      expect(session.confirm(draft.value.identity, draft.value.revision, "event:confirm").ok).toBe(
        true,
      );
      expect(() => new PlanningSession("plan2", invalid)).toThrow();
      expect(session.updateInputs(invalid)).toMatchObject({ ok: false, error: { kind: "input" } });
      expect(session.review()).toMatchObject({
        eligible: false,
        status: "invalidated",
        decision: null,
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
    const result = await session.generate({ model, runId: "run", signal: controller.signal });
    expect(result.ok).toBe(false);
    expect(session.review()).toBeNull();
  });
});
