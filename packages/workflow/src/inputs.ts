import {
  ANY_TASK_CLASS,
  acceptanceSourceIssues,
  indexWorkflowSources,
  snapshotResult,
  type TaskContract,
  type TaskMetadata,
  type ValidationIssue,
  type ValidationResult,
  validateTaskContract,
  validateTaskMetadata,
  validateWorkflowSource,
  type WorkflowSource,
} from "@lorelum/judge-protocol";

/** Host task metadata when the model is to propose acceptance criteria. */
export type CandidateTask = TaskMetadata;

export interface PlanningInputs {
  readonly task: TaskContract | CandidateTask;
  readonly sources: readonly WorkflowSource[];
}

function failure(
  path: string,
  message: string,
  code: ValidationIssue["code"] = "schema",
): ValidationResult<never> {
  return { ok: false, issues: [{ path, code, message }] };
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
  const task =
    record(value) && Object.hasOwn(value, "acceptance")
      ? validateTaskContract(value)
      : validateTaskMetadata(value);
  if (!task.ok) return nestedIssues("$.task", task.issues);
  if (task.value.taskClass === ANY_TASK_CLASS) {
    return failure(
      "$.task.taskClass",
      "a candidate task must specify an individual task class",
      "invalid_applicability",
    );
  }
  return task;
}

/** Validates host premises and returns a detached snapshot before a model is called. */
export function validatePlanningInputs(input: unknown): ValidationResult<PlanningInputs> {
  const copied = snapshotResult(input);
  if (!copied.ok) return copied;
  const { value } = copied;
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
  const { byId, issues: duplicates } = indexWorkflowSources(sources);
  const acceptance = "acceptance" in task.value ? task.value.acceptance : undefined;
  const issues = acceptance
    ? duplicates.concat(acceptanceSourceIssues(acceptance, byId))
    : duplicates;
  if (issues.length) return { ok: false, issues };
  if (!acceptance && !sources.some((source) => source.status === "available")) {
    return failure("$.sources", "proposing acceptance criteria requires an available source");
  }
  return { ok: true, value: { task: task.value, sources } };
}
