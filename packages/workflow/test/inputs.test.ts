import { describe, expect, test } from "bun:test";
import type { TaskContract, WorkflowSource } from "@lorelum/judge-protocol";
import { type CandidateTask, validatePlanningInputs } from "@lorelum/judge-workflow";

const candidate: CandidateTask = {
  schema: "lorelum.judge.task-contract/v1",
  id: "task-1",
  taskClass: "code",
  text: "Build it",
};
const source: WorkflowSource = {
  id: "user-1",
  kind: "user",
  locator: "request:1",
  version: "1",
  content: "Build it",
  status: "available",
};
const task: TaskContract = {
  ...candidate,
  acceptance: [{ id: "a1", text: "Works", source: { origin: "user", ref: source.id } }],
};

describe("planning inputs", () => {
  test("returns detached host metadata and source records", () => {
    const inputs = { task: { ...candidate }, sources: [{ ...source }] };
    const result = validatePlanningInputs(inputs);
    expect(result).toEqual({ ok: true, value: inputs });
    if (!result.ok) throw new Error("Expected valid planning inputs");
    inputs.task.text = "changed";
    inputs.sources.length = 0;
    expect(result.value).toEqual({ task: candidate, sources: [source] });
  });

  test("requires exactly a task and an array of valid, uniquely identified sources", () => {
    for (const bad of [
      null,
      [],
      { task: candidate },
      { sources: [source] },
      { task: candidate, sources: [source], extra: true },
      { task: candidate, sources: {} },
      { task: candidate, sources: [{ ...source, version: "" }] },
      { task: candidate, sources: [{ ...source, content: "" }] },
      { task: candidate, sources: [{ ...source, kind: "decision" }] },
      { task: candidate, sources: [source, { ...source, version: "2" }] },
      {
        task: candidate,
        get sources() {
          throw new Error("unreadable manifest");
        },
      },
    ]) {
      expect(validatePlanningInputs(bad).ok).toBe(false);
    }
  });

  test("uses protocol snapshot issues for unreadable inputs", () => {
    const input = {
      task: candidate,
      sources: [
        {
          ...source,
          get content() {
            throw new Error("unreadable content");
          },
        },
      ],
    };
    expect(validatePlanningInputs(input)).toEqual({
      ok: false,
      issues: [
        {
          path: "$.sources[0].content",
          code: "schema",
          message: "input could not be read: unreadable content",
        },
      ],
    });
  });

  test("validates candidate fields and requires available material to propose acceptance", () => {
    for (const bad of [
      null,
      { ...candidate, schema: "other/v1" },
      { ...candidate, id: "" },
      { ...candidate, taskClass: "*" },
      { ...candidate, taskClass: "" },
      { ...candidate, text: 1 },
      { ...candidate, extra: true },
      { ...candidate, acceptance: [] },
      { ...candidate, acceptance: undefined },
    ]) {
      expect(validatePlanningInputs({ task: bad, sources: [source] }).ok).toBe(false);
    }
    for (const sources of [
      [],
      [
        { ...source, status: "truncated" },
        { ...source, id: "s2", status: "unavailable" },
      ],
    ]) {
      expect(validatePlanningInputs({ task: candidate, sources }).ok).toBe(false);
    }
  });

  test("checks full task contracts and maps acceptance references to available manifest IDs", () => {
    const ref = "audit:decision-17";
    const acceptance = { id: "a1", text: "Works", source: { origin: "decision", ref } };
    const external = { ...task, acceptance: [acceptance] };
    expect(
      validatePlanningInputs({ task: external, sources: [{ ...source, locator: ref }] }).ok,
    ).toBe(false);
    const sources = [{ ...source, id: ref }];
    expect(validatePlanningInputs({ task: external, sources }).ok).toBe(true);
    for (const status of ["unavailable", "truncated"]) {
      expect(
        validatePlanningInputs({ task: external, sources: [{ ...source, id: ref, status }] }).ok,
      ).toBe(false);
    }
    for (const bad of [
      { ...external, taskClass: "*" },
      { ...external, acceptance: [acceptance, acceptance] },
      { ...external, acceptance: [{ ...acceptance, source: { origin: "model", ref } }] },
    ]) {
      expect(validatePlanningInputs({ task: bad, sources }).ok).toBe(false);
    }
  });
});
