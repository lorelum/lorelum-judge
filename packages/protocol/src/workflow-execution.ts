import { isDeepStrictEqual } from "node:util";
import canonicalize from "canonicalize";
import type { WorkflowAuthorization } from "./generated/workflow-authorization.js";
import type { WorkflowCheckResult } from "./generated/workflow-check-result.js";
import type { WorkflowCheckSpec } from "./generated/workflow-check-spec.js";
import type { WorkflowEvidence } from "./generated/workflow-evidence.js";
import type { WorkflowExecution } from "./generated/workflow-execution.js";
import type { WorkflowPlan } from "./generated/workflow-plan.js";
import type { WorkflowReport } from "./generated/workflow-report.js";
import type { WorkflowWorkspace } from "./generated/workflow-workspace.js";
import { identifyValidated, identityOf } from "./identity.js";
import type { IdentityOutcome } from "./measurement.js";
import authorizationSchema from "./schemas/workflow-authorization.schema.json" with {
  type: "json",
};
import checkResultSchema from "./schemas/workflow-check-result.schema.json" with { type: "json" };
import checkSpecSchema from "./schemas/workflow-check-spec.schema.json" with { type: "json" };
import evidenceSchema from "./schemas/workflow-evidence.schema.json" with { type: "json" };
import executionSchema from "./schemas/workflow-execution.schema.json" with { type: "json" };
import reportSchema from "./schemas/workflow-report.schema.json" with { type: "json" };
import workspaceSchema from "./schemas/workflow-workspace.schema.json" with { type: "json" };
import {
  compileSchema,
  failed,
  guarded,
  schemaIssues,
  snapshot,
  type ValidationIssue,
  type ValidationResult,
} from "./validation.js";
import { validateWorkflowPlan } from "./workflow-plan.js";

export type {
  WorkflowAuthorization,
  WorkflowCheckResult,
  WorkflowCheckSpec,
  WorkflowEvidence,
  WorkflowExecution,
  WorkflowReport,
  WorkflowWorkspace,
};

export interface WorkflowRecordChain {
  readonly plan: WorkflowPlan;
  readonly workspace: WorkflowWorkspace;
  readonly authorization: WorkflowAuthorization;
  readonly execution: WorkflowExecution;
  readonly evidence: WorkflowEvidence;
  readonly report: WorkflowReport;
}

/** Proposed authorization record before the host makes its decision. */
export type WorkflowPermission = Omit<WorkflowAuthorization, "decision" | "decisionRef">;

function recordValidator<T>(
  schema: object,
  inspect?: (record: T, issues: ValidationIssue[]) => void,
) {
  const check = compileSchema<T>(schema);
  function validateCopy(value: unknown): ValidationResult<T> {
    if (!check(value)) return { ok: false, issues: schemaIssues(check.errors) };
    if (inspect) {
      const issues: ValidationIssue[] = [];
      inspect(value, issues);
      if (issues.length) return { ok: false, issues };
    }
    return { ok: true, value };
  }
  return {
    validateCopy,
    validate(input: unknown): ValidationResult<T> {
      return guarded(() => validateCopy(snapshot(input)), failed);
    },
  };
}

// Compile referenced schemas before their consumers on the shared validator.
const workspaceRecord = recordValidator<WorkflowWorkspace>(workspaceSchema, inspectWorkspace);
export const validateWorkflowCheckSpec =
  recordValidator<WorkflowCheckSpec>(checkSpecSchema).validate;
export const validateWorkflowCheckResult =
  recordValidator<WorkflowCheckResult>(checkResultSchema).validate;
const authorizationRecord = recordValidator<WorkflowAuthorization>(
  authorizationSchema,
  inspectPermission,
);
const {
  decision: _decision,
  decisionRef: _decisionRef,
  ...permissionProperties
} = authorizationSchema.properties;
const permissionRecord = recordValidator<WorkflowPermission>(
  {
    ...authorizationSchema,
    $id: "urn:lorelum:judge:workflow-permission:v1",
    required: authorizationSchema.required.filter((key) =>
      Object.hasOwn(permissionProperties, key),
    ),
    properties: permissionProperties,
  },
  inspectPermission,
);
const executionRecord = recordValidator<WorkflowExecution>(executionSchema);
const evidenceRecord = recordValidator<WorkflowEvidence>(evidenceSchema, inspectEvidence);
const reportRecord = recordValidator<WorkflowReport>(reportSchema);

/** An inventory of the captured workspace. */
export const validateWorkflowWorkspace = workspaceRecord.validate;
/** A descriptive record of the host's authorization decision. */
export const validateWorkflowAuthorization = authorizationRecord.validate;
export const validateWorkflowPermission = permissionRecord.validate;
export const validateWorkflowExecution = executionRecord.validate;
export const validateWorkflowEvidence = evidenceRecord.validate;
export const validateWorkflowReport = reportRecord.validate;

function issue(issues: ValidationIssue[], path: string, message: string): void {
  issues.push({ path, code: "schema", message });
}

function inspectWorkspace(value: WorkflowWorkspace, issues: ValidationIssue[]): void {
  const directories = new Set<string>();
  value.directories.forEach(({ path }, i) => {
    if (directories.has(path))
      issue(issues, `$.directories[${i}].path`, "duplicate directory path");
    directories.add(path);
  });
  const paths = new Set<string>();
  value.files.forEach(({ path, status }, i) => {
    if (paths.has(path)) issue(issues, `$.files[${i}].path`, "duplicate path");
    paths.add(path);
    if (status === "present" && directories.has(path))
      issue(issues, `$.files[${i}].path`, "a present file and directory cannot share a path");
  });
}

function inspectPermission(value: WorkflowPermission, issues: ValidationIssue[]): void {
  if (
    value.expiresAt !== null &&
    (!Number.isFinite(Date.parse(value.expiresAt)) ||
      new Date(value.expiresAt).toISOString() !== value.expiresAt)
  )
    issue(issues, "$.expiresAt", "expected a canonical UTC timestamp");
  const verification = value.verification;
  if (verification === null) return;
  const verificationId = identityOf(verification.schema, verification);
  if (!verificationId.ok || verificationId.identity !== value.verificationIdentity)
    issue(issues, "$.verificationIdentity", "verification identity does not match configuration");
  const ids = new Set<string>();
  verification.checks.forEach((spec, i) => {
    const path = `$.verification.checks[${i}]`;
    if (ids.has(spec.id)) issue(issues, `${path}.id`, "duplicate check id");
    ids.add(spec.id);
    if (!isDeepStrictEqual(spec.readPaths, value.commandReadPaths))
      issue(issues, `${path}.readPaths`, "check read scope must match recorded command access");
    if (
      !value.commands.some(
        (command) =>
          command.executable === spec.executable &&
          command.cwd === spec.cwd &&
          isDeepStrictEqual(command.args, spec.args),
      )
    )
      issue(issues, path, "check command is not recorded in authorization");
    if (
      spec.timeoutMs > value.limits.commandTimeMs ||
      spec.maxOutputBytes > value.limits.outputBytes
    )
      issue(issues, path, "check limits exceed recorded authorization");
  });
}

function inspectEvidence(value: WorkflowEvidence, issues: ValidationIssue[]): void {
  const ids = new Set<string>();
  value.checks.forEach(({ spec }, i) => {
    if (ids.has(spec.id)) issue(issues, `$.checks[${i}].spec.id`, "duplicate check id");
    ids.add(spec.id);
  });
}

export function workflowWorkspaceIdentity(input: unknown): IdentityOutcome {
  return identifyValidated(validateWorkflowWorkspace(input));
}
export function workflowAuthorizationIdentity(input: unknown): IdentityOutcome {
  return identifyValidated(validateWorkflowAuthorization(input));
}
export function workflowExecutionIdentity(input: unknown): IdentityOutcome {
  return identifyValidated(validateWorkflowExecution(input));
}
export function workflowEvidenceIdentity(input: unknown): IdentityOutcome {
  return identifyValidated(validateWorkflowEvidence(input));
}
export function workflowReportIdentity(input: unknown): IdentityOutcome {
  return identifyValidated(validateWorkflowReport(input));
}

type ChainInput = Record<keyof WorkflowRecordChain, unknown>;
type ChainDraft = Pick<WorkflowRecordChain, "plan" | "workspace" | "authorization"> & {
  readonly execution: Omit<WorkflowExecution, "authorizationIdentity">;
  readonly evidence: Omit<WorkflowEvidence, "executionIdentity">;
  readonly report: Omit<WorkflowReport, "executionIdentity" | "evidenceIdentity">;
};

/** Supply derived links on a detached draft. An explicit link remains a claim to verify. */
function supplyLink(record: unknown, key: string, source: IdentityOutcome): void {
  if (source.ok && record !== null && typeof record === "object" && !Object.hasOwn(record, key))
    (record as Record<string, unknown>)[key] = source.identity;
}

/** Bind generated records to their checked predecessors and validate the complete chain. */
export function buildWorkflowRecordChain(draft: ChainDraft): ValidationResult<WorkflowRecordChain> {
  return checkRecordChain(draft, "build");
}

/** Validate linked records together. This verifies consistency, not current authorization. */
export function validateWorkflowRecordChain(
  input: ChainInput,
): ValidationResult<WorkflowRecordChain> {
  return checkRecordChain(input, "read");
}

function checkRecordChain(
  input: ChainInput,
  mode: "build" | "read",
): ValidationResult<WorkflowRecordChain> {
  return guarded<ValidationResult<WorkflowRecordChain>>(() => {
    const copy = snapshot(input) as typeof input;
    const plan = validateWorkflowPlan(copy.plan);
    const workspace = workspaceRecord.validateCopy(copy.workspace);
    const authorization = authorizationRecord.validateCopy(copy.authorization);
    const authorizationId = identifyValidated(authorization);
    if (mode === "build") supplyLink(copy.execution, "authorizationIdentity", authorizationId);
    const execution = executionRecord.validateCopy(copy.execution);
    const executionId = identifyValidated(execution);
    if (mode === "build") supplyLink(copy.evidence, "executionIdentity", executionId);
    const evidence = evidenceRecord.validateCopy(copy.evidence);
    const evidenceId = identifyValidated(evidence);
    if (mode === "build") {
      supplyLink(copy.report, "executionIdentity", executionId);
      supplyLink(copy.report, "evidenceIdentity", evidenceId);
    }
    const report = reportRecord.validateCopy(copy.report);
    const issues: ValidationIssue[] = [];
    for (const [name, validation] of Object.entries({
      plan,
      workspace,
      authorization,
      execution,
      evidence,
      report,
    })) {
      if (!validation.ok)
        for (const item of validation.issues)
          issues.push({ ...item, path: `$.${name}${item.path.slice(1)}` });
    }
    if (
      !plan.ok ||
      !workspace.ok ||
      !authorization.ok ||
      !execution.ok ||
      !evidence.ok ||
      !report.ok
    )
      return { ok: false, issues };
    const planId = identifyValidated(plan);
    const workspaceId = identifyValidated(workspace);
    if (!planId.ok || !workspaceId.ok || !authorizationId.ok || !executionId.ok || !evidenceId.ok)
      return failed({
        path: "$",
        code: "identity_mismatch",
        message: "could not identify records",
      });
    const mismatch = (path: string, matches: boolean) => {
      if (!matches)
        issues.push({ path, code: "identity_mismatch", message: "record binding does not match" });
    };
    mismatch("$.authorization.planIdentity", authorization.value.planIdentity === planId.identity);
    mismatch(
      "$.authorization.planRevision",
      authorization.value.planRevision === plan.value.revision,
    );
    mismatch(
      "$.authorization.workspaceIdentity",
      authorization.value.workspaceIdentity === workspaceId.identity,
    );
    mismatch("$.execution.planIdentity", execution.value.planIdentity === planId.identity);
    mismatch("$.execution.planRevision", execution.value.planRevision === plan.value.revision);
    mismatch(
      "$.execution.workspaceIdentity",
      execution.value.workspaceIdentity === workspaceId.identity,
    );
    mismatch(
      "$.execution.authorizationIdentity",
      execution.value.authorizationIdentity === authorizationId.identity,
    );
    mismatch(
      "$.evidence.executionIdentity",
      evidence.value.executionIdentity === executionId.identity,
    );
    mismatch("$.report.executionIdentity", report.value.executionIdentity === executionId.identity);
    mismatch("$.report.evidenceIdentity", report.value.evidenceIdentity === evidenceId.identity);
    mismatch("$.report.planIdentity", report.value.planIdentity === planId.identity);
    mismatch(
      "$.report.candidateIdentity",
      report.value.candidateIdentity === evidence.value.candidateIdentity,
    );
    if (authorization.value.decision === "denied") {
      if (execution.value.status === "completed")
        issue(issues, "$.execution.status", "denied execution cannot be completed");
      const usage = execution.value.usage;
      if (
        usage.actions ||
        usage.modelCalls ||
        usage.commands ||
        usage.commandTimeMs ||
        usage.outputBytes
      )
        issue(issues, "$.execution.usage", "denied execution cannot record work or output");
      if (evidence.value.candidateIdentity !== null)
        issue(
          issues,
          "$.evidence.candidateIdentity",
          "denied execution cannot produce a candidate",
        );
      if (evidence.value.checks.some(({ result }) => result.status !== "not_started"))
        issue(issues, "$.evidence.checks", "denied execution cannot start verification checks");
      if (
        report.value.reviewIdentity !== null ||
        report.value.gateIdentity !== null ||
        report.value.diff !== "" ||
        report.value.quality !== "unknown" ||
        report.value.checks !== "incomplete" ||
        report.value.enforcement === "eligible"
      )
        issue(issues, "$.report", "denied execution cannot report review or candidate results");
    }
    const checkIds = new Set(plan.value.checks.map((check) => check.id));
    const configuredChecks = new Map(
      (authorization.value.verification?.checks ?? []).map((check) => [check.id, check]),
    );
    for (const id of configuredChecks.keys())
      if (!checkIds.has(id))
        issue(issues, "$.authorization.verification.checks", `unknown plan check "${id}"`);
    for (const [i, { spec }] of evidence.value.checks.entries()) {
      const approved = configuredChecks.get(spec.id);
      if (!approved || canonicalize(approved) !== canonicalize(spec))
        issue(
          issues,
          `$.evidence.checks[${i}].spec`,
          "check does not match the recorded verification configuration",
        );
    }
    const complete =
      evidence.value.checks.length === checkIds.size &&
      evidence.value.checks.every(
        ({ result }) => result.status === "passed" || result.status === "failed",
      );
    if (report.value.checks === "complete" && !complete)
      issue(
        issues,
        "$.report.checks",
        "complete checks require a completed result for each plan check",
      );
    if (
      report.value.enforcement === "eligible" &&
      authorization.value.verification?.reviewConfigurationIdentity == null
    )
      issue(
        issues,
        "$.report.enforcement",
        "eligibility requires an identified review configuration",
      );
    if (
      report.value.enforcement === "eligible" &&
      evidence.value.checks.some(
        ({ result, spec }) =>
          result.status !== "passed" || spec.version === null || spec.environmentIdentity === null,
      )
    )
      issue(
        issues,
        "$.report.enforcement",
        "failed, incomplete or unprovenanced checks cannot be eligible",
      );
    if (issues.length) return { ok: false, issues };
    return {
      ok: true,
      value: {
        plan: plan.value,
        workspace: workspace.value,
        authorization: authorization.value,
        execution: execution.value,
        evidence: evidence.value,
        report: report.value,
      },
    };
  }, failed);
}
