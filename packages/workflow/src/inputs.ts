import {
  ANY_TASK_CLASS,
  indexWorkflowSources,
  snapshot,
  type TaskContract,
  type ValidationIssue,
  type ValidationResult,
  validateTaskContract,
  validateWorkflowSource,
  type WorkflowSource,
} from "@lorelum/judge-protocol";

/** Host task metadata when the model is to propose acceptance criteria. */
export type CandidateTask = Omit<TaskContract, "acceptance">;

export interface PlanningInputs {
  readonly task: TaskContract | CandidateTask;
  readonly sources: readonly WorkflowSource[];
}

function failure(path: string, message: string): ValidationResult<never> {
  return { ok: false, issues: [{ path, code: "schema", message }] };
}

function nestedIssues(path: string, issues: readonly ValidationIssue[]): ValidationResult<never> {
  return {
    ok: false,
    issues: issues.map((issue) => ({ ...issue, path: path + issue.path.slice(1) })),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTask(value: unknown): ValidationResult<PlanningInputs["task"]> {
  if (!record(value)) return failure("$.task", "expected a task object");
  if ("acceptance" in value) {
    const task = validateTaskContract(value);
    return task.ok ? task : nestedIssues("$.task", task.issues);
  }
  const { schema, id, taskClass, text } = value;
  if (schema !== "lorelum.judge.task-contract/v1")
    return failure("$.task.schema", "invalid task schema");
  if (typeof id !== "string" || !id) return failure("$.task.id", "expected a nonempty task id");
  if (typeof taskClass !== "string" || !taskClass)
    return failure("$.task.taskClass", "expected a nonempty task class");
  if (taskClass === ANY_TASK_CLASS) {
    return {
      ok: false,
      issues: [
        {
          path: "$.task.taskClass",
          code: "invalid_applicability",
          message: "a candidate task must specify an individual task class",
        },
      ],
    };
  }
  if (typeof text !== "string" || !text)
    return failure("$.task.text", "expected nonempty task text");
  if (Object.keys(value).length !== 4) return failure("$.task", "unexpected candidate task field");
  return { ok: true, value: { schema, id, taskClass, text } };
}

/** Validates host premises and returns a detached snapshot before a model is called. */
export function validatePlanningInputs(input: unknown): ValidationResult<PlanningInputs> {
  let value: unknown;
  try {
    value = snapshot(input);
  } catch (error) {
    const path =
      error instanceof Error && "path" in error && typeof error.path === "string"
        ? error.path
        : "$";
    return failure(path, error instanceof Error ? error.message : "unreadable planning inputs");
  }
  if (
    !record(value) ||
    !Object.hasOwn(value, "task") ||
    !Object.hasOwn(value, "sources") ||
    Object.keys(value).length !== 2
  ) {
    return failure("$", "expected an object containing only task and sources");
  }
  const task = readTask(value.task);
  if (!task.ok) return task;
  if (!Array.isArray(value.sources)) return failure("$.sources", "expected an array of sources");
  const sources: WorkflowSource[] = [];
  for (const [index, item] of value.sources.entries()) {
    const source = validateWorkflowSource(item);
    if (!source.ok) return nestedIssues(`$.sources[${index}]`, source.issues);
    sources.push(source.value);
  }
  const acceptance = "acceptance" in task.value ? task.value.acceptance : undefined;
  const { issues } = indexWorkflowSources(sources, acceptance);
  if (issues.length) return { ok: false, issues };
  if (!acceptance && !sources.some((source) => source.status === "available")) {
    return failure("$.sources", "proposing acceptance criteria requires an available source");
  }
  return { ok: true, value: { task: task.value, sources } };
}
