import { expect } from "bun:test";
import type { TaskContract, WorkflowPlan, WorkflowSource } from "@lorelum/judge-protocol";
import type { JsonValue, ModelPort, ModelRequest } from "@lorelum/judge-runtime";
import {
  type GeneratePlanOptions,
  type PlanningDisclosurePreview,
  type PlanningInputs,
  type PlanningSession,
  planningModelMessages,
} from "@lorelum/judge-workflow";

export const task: TaskContract = {
  schema: "lorelum.judge.task-contract/v1",
  id: "task-1",
  taskClass: "cli",
  text: "Add JSON output",
  acceptance: [{ id: "a1", text: "Print JSON", source: { origin: "user" as const, ref: "s1" } }],
};
export const sources: WorkflowSource[] = [
  {
    id: "s1",
    kind: "user",
    locator: "request:1",
    version: "1",
    content: "Print JSON",
    status: "available",
  },
];
export const inputs: PlanningInputs = { task, sources };
export const signal = new AbortController().signal;

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture value");
  return value;
}

export function expectReviewedRequest(sent: ModelRequest, preview: PlanningDisclosurePreview) {
  const { config, ...payload } = preview.request;
  expect(sent.config ?? null).toEqual(config);
  expect(sent.messages).toEqual(planningModelMessages(preview.request));
  expect(JSON.parse(required(sent.messages[1]).content)).toEqual(payload);
}

export type Prompt = {
  id: string;
  revision: number;
  task: typeof task;
  sources: WorkflowSource[];
  instructions: string;
};
export function proposal(prompt: Prompt): WorkflowPlan {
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
export function modelFor(
  change: (plan: WorkflowPlan, request: ModelRequest) => unknown = (plan) => plan,
): ModelPort {
  return {
    async generate(request) {
      const prompt = JSON.parse(required(request.messages[1]).content) as Prompt;
      return { kind: "structured", value: change(proposal(prompt), request) as JsonValue };
    },
  };
}
export function authorize(
  session: PlanningSession,
  {
    model,
    instructions,
    config,
    resolution,
  }: Pick<GeneratePlanOptions, "model" | "instructions" | "config" | "resolution">,
) {
  const preview = session.previewModelDisclosure(model, instructions, config, resolution);
  const result = session.authorizeModelDisclosure(model, preview.identity);
  if (!result.ok) throw new Error("expected disclosure authorization", { cause: result.error });
  return result.value;
}

export function generateWithDisclosure(
  session: PlanningSession,
  options: Omit<GeneratePlanOptions, "disclosureIdentity">,
) {
  return session.generate({
    ...options,
    disclosureIdentity: authorize(session, options),
  });
}
export function generate(session: PlanningSession, model = modelFor(), instructions?: string) {
  return generateWithDisclosure(session, {
    model,
    runId: "run",
    signal,
    ...(instructions === undefined ? {} : { instructions }),
  });
}
