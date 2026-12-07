import type { WorkflowDecision } from "./generated/workflow-decision.js";
import type { WorkflowPlan } from "./generated/workflow-plan.js";
import type { WorkflowSource } from "./generated/workflow-source.js";
import { identifyValidated } from "./identity.js";
import type { IdentityOutcome } from "./measurement.js";
import taskContractSchema from "./schemas/task-contract.schema.json" with { type: "json" };
import workflowDecisionSchema from "./schemas/workflow-decision.schema.json" with { type: "json" };
import workflowPlanSchema from "./schemas/workflow-plan.schema.json" with { type: "json" };
import { ANY_TASK_CLASS, type TaskContract, validateTaskContract } from "./task-contract.js";
import {
  compileSchema,
  failed,
  guarded,
  prefixIssues,
  schemaIssues,
  snapshot,
  type ValidationIssue,
  type ValidationResult,
} from "./validation.js";

export type { WorkflowDecision, WorkflowPlan, WorkflowSource };

/** Host task metadata when acceptance criteria are to be proposed. */
export type CandidateTask = Omit<TaskContract, "acceptance">;

export interface PlanningInputs {
  readonly task: TaskContract | CandidateTask;
  readonly sources: readonly WorkflowSource[];
}

const checkInputs = compileSchema<PlanningInputs>({
  type: "object",
  additionalProperties: false,
  required: ["task", "sources"],
  properties: {
    task: {
      type: taskContractSchema.type,
      additionalProperties: taskContractSchema.additionalProperties,
      required: taskContractSchema.required.filter((key) => key !== "acceptance"),
      properties: taskContractSchema.properties,
    },
    sources: workflowPlanSchema.properties.sources,
  },
});
const checkPlan = compileSchema<WorkflowPlan>(workflowPlanSchema);
const checkDecision = compileSchema<WorkflowDecision>(workflowDecisionSchema);

/** Validates a host-reported decision, without authenticating the host or authorizing operations. */
export function validateWorkflowDecision(input: unknown): ValidationResult<WorkflowDecision> {
  return guarded<ValidationResult<WorkflowDecision>>(() => {
    const value = snapshot(input);
    return checkDecision(value)
      ? { ok: true, value }
      : { ok: false, issues: schemaIssues(checkDecision.errors) };
  }, failed);
}

/** Checks host premises before a model is called and returns a detached snapshot. */
export function validatePlanningInputs(input: unknown): ValidationResult<PlanningInputs> {
  return guarded<ValidationResult<PlanningInputs>>(() => {
    const value = snapshot(input);
    if (!checkInputs(value)) return { ok: false, issues: schemaIssues(checkInputs.errors) };
    const issues: ValidationIssue[] = [];
    checkPremises(value, issues);
    return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
  }, failed);
}

function checkPremises(
  { task, sources }: PlanningInputs,
  issues: ValidationIssue[],
): Map<string, WorkflowSource> {
  const byId = new Map<string, WorkflowSource>();
  sources.forEach((source, index) => {
    if (byId.has(source.id)) {
      issues.push({
        path: `$.sources[${index}].id`,
        code: "schema",
        message: `duplicate source id "${source.id}"`,
      });
    }
    byId.set(source.id, source);
  });

  if ("acceptance" in task) {
    const contract = validateTaskContract(task);
    if (!contract.ok) issues.push(...prefixIssues(contract.issues, "$.task"));
    task.acceptance.forEach((item, index) => {
      const source = byId.get(item.source.ref);
      if (source?.status !== "available") {
        issues.push({
          path: `$.task.acceptance[${index}].source.ref`,
          code: "schema",
          message: source ? "acceptance requires an available source" : "source does not exist",
        });
      }
    });
  } else if (task.taskClass === ANY_TASK_CLASS) {
    issues.push({
      path: "$.task.taskClass",
      code: "invalid_applicability",
      message: "a candidate task must specify an individual task class",
    });
  } else if (!sources.some((source) => source.status === "available")) {
    issues.push({
      path: "$.sources",
      code: "schema",
      message: "proposing acceptance criteria requires an available source",
    });
  }
  return byId;
}

/** Validates the plan shape, task semantics, provenance, and complete acceptance coverage. */
export function validateWorkflowPlan(input: unknown): ValidationResult<WorkflowPlan> {
  return guarded<ValidationResult<WorkflowPlan>>(() => {
    const value = snapshot(input);
    if (!checkPlan(value)) return { ok: false, issues: schemaIssues(checkPlan.errors) };

    const issues: ValidationIssue[] = [];
    const issue = (path: string, message: string) => issues.push({ path, code: "schema", message });
    const sources = checkPremises(value, issues);
    const acceptance = new Set(value.task.acceptance.map((item) => item.id));

    for (const kind of ["steps", "checks"] as const) {
      const ids = new Set<string>();
      const covered = new Set<string>();
      value[kind].forEach((item, index) => {
        if (ids.has(item.id)) issue(`$.${kind}[${index}].id`, `duplicate ${kind} id "${item.id}"`);
        ids.add(item.id);
        const refs = new Set<string>();
        item.acceptanceIds.forEach((id, refIndex) => {
          const path = `$.${kind}[${index}].acceptanceIds[${refIndex}]`;
          if (!acceptance.has(id)) issue(path, `unknown acceptance id "${id}"`);
          if (refs.has(id)) issue(path, `duplicate acceptance reference "${id}"`);
          refs.add(id);
          covered.add(id);
        });
      });
      value.task.acceptance.forEach((item, index) => {
        if (!covered.has(item.id))
          issue(`$.task.acceptance[${index}].id`, `acceptance has no ${kind} reference`);
      });
    }
    const conflictIds = new Set<string>();
    value.conflicts.forEach((conflict, index) => {
      if (conflictIds.has(conflict.id))
        issue(`$.conflicts[${index}].id`, `duplicate conflict id "${conflict.id}"`);
      conflictIds.add(conflict.id);
      const refs = new Set<string>();
      conflict.sourceIds.forEach((id, refIndex) => {
        const path = `$.conflicts[${index}].sourceIds[${refIndex}]`;
        if (!sources.has(id)) issue(path, `unknown source id "${id}"`);
        if (refs.has(id)) issue(path, `duplicate source reference "${id}"`);
        refs.add(id);
      });
    });
    return issues.length === 0 ? { ok: true, value } : { ok: false, issues };
  }, failed);
}

/** Covers the entire validated plan, including all source versions, content and order. */
export function workflowPlanIdentity(input: unknown): IdentityOutcome {
  return guarded<IdentityOutcome>(() => identifyValidated(validateWorkflowPlan(input)), failed);
}
