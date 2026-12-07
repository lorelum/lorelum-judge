import type { WorkflowDecision } from "./generated/workflow-decision.js";
import type { WorkflowPlan } from "./generated/workflow-plan.js";
import type { WorkflowSource } from "./generated/workflow-source.js";
import { identifyValidated } from "./identity.js";
import type { IdentityOutcome } from "./measurement.js";
import workflowDecisionSchema from "./schemas/workflow-decision.schema.json" with { type: "json" };
import workflowPlanSchema from "./schemas/workflow-plan.schema.json" with { type: "json" };
import workflowSourceSchema from "./schemas/workflow-source.schema.json" with { type: "json" };
import { type TaskContract, validateTaskContract } from "./task-contract.js";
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

const checkSource = compileSchema<WorkflowSource>(workflowSourceSchema);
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

/** Validates one source record, including the content requirement for available material. */
export function validateWorkflowSource(input: unknown): ValidationResult<WorkflowSource> {
  return guarded<ValidationResult<WorkflowSource>>(() => {
    const value = snapshot(input);
    return checkSource(value)
      ? { ok: true, value }
      : { ok: false, issues: schemaIssues(checkSource.errors) };
  }, failed);
}

/** Indexes validated source records and reports duplicate IDs. */
export function indexWorkflowSources(sources: readonly WorkflowSource[]): {
  byId: ReadonlyMap<string, WorkflowSource>;
  issues: ValidationIssue[];
} {
  const issues: ValidationIssue[] = [];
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
  return { byId, issues };
}

/** Checks that each acceptance reference identifies an available source in the manifest. */
export function acceptanceSourceIssues(
  acceptance: TaskContract["acceptance"],
  byId: ReadonlyMap<string, WorkflowSource>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  acceptance.forEach((item, index) => {
    const source = byId.get(item.source.ref);
    if (source?.status !== "available") {
      issues.push({
        path: `$.task.acceptance[${index}].source.ref`,
        code: "schema",
        message: source ? "acceptance requires an available source" : "source does not exist",
      });
    }
  });
  return issues;
}

/** Validates the plan shape, task semantics, provenance, and complete acceptance coverage. */
export function validateWorkflowPlan(input: unknown): ValidationResult<WorkflowPlan> {
  return guarded<ValidationResult<WorkflowPlan>>(() => {
    const value = snapshot(input);
    if (!checkPlan(value)) return { ok: false, issues: schemaIssues(checkPlan.errors) };

    const { byId: sources, issues: duplicates } = indexWorkflowSources(value.sources);
    const issues = duplicates.concat(acceptanceSourceIssues(value.task.acceptance, sources));
    const issue = (path: string, message: string) => issues.push({ path, code: "schema", message });
    const contract = validateTaskContract(value.task);
    if (!contract.ok) issues.push(...prefixIssues(contract.issues, "$.task"));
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
