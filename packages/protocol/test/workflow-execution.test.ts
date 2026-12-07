import { describe, expect, test } from "bun:test";
import {
  buildWorkflowRecordChain,
  identityOf,
  validateWorkflowAuthorization,
  validateWorkflowCheckResult,
  validateWorkflowCheckSpec,
  validateWorkflowEvidence,
  validateWorkflowPermission,
  validateWorkflowRecordChain,
  validateWorkflowReport,
  validateWorkflowWorkspace,
  type WorkflowCheckResult,
  type WorkflowRecordChain,
  workflowAuthorizationIdentity,
  workflowEvidenceIdentity,
  workflowExecutionIdentity,
  workflowPlanIdentity,
  workflowWorkspaceIdentity,
} from "../src/index.js";

const hash = `sha256:${"a".repeat(64)}`;
const plan = {
  schema: "workflow-plan/v1",
  id: "p",
  revision: 1,
  sources: [
    {
      id: "s",
      kind: "user",
      locator: "request:1",
      version: "1",
      content: "Build",
      status: "available",
    },
  ],
  task: {
    schema: "lorelum.judge.task-contract/v1",
    id: "t",
    taskClass: "code",
    text: "Build",
    acceptance: [{ id: "a", text: "Works", source: { origin: "user", ref: "s" } }],
  },
  goal: "Build",
  scope: ["src"],
  steps: [{ id: "step", description: "Build", acceptanceIds: ["a"] }],
  checks: [{ id: "check", description: "Check", acceptanceIds: ["a"] }],
  nonGoals: [],
  missing: [],
  conflicts: [],
};
const limits = {
  totalTimeMs: 1000,
  commandTimeMs: 100,
  modelCalls: 1,
  actions: 2,
  commands: 1,
  outputBytes: 100,
};
function id(outcome: { ok: true; identity: string } | { ok: false }): string {
  if (!outcome.ok) throw new Error("invalid test record");
  return outcome.identity;
}
function records(decision: "approved" | "denied" = "approved", timeoutMs = 100) {
  const workspace = {
    schema: "workflow-workspace/v1",
    sourceIdentity: hash,
    gitIdentity: hash,
    rootIdentity: { dev: "1", ino: "2" },
    directories: [{ path: "src", mode: 0o750 }],
    files: [
      {
        path: "src/a",
        source: "modified",
        excluded: false,
        exclusionReason: null,
        status: "present",
        contentIdentity: hash,
        mode: 420,
      },
    ],
  };
  const check = {
    id: "check",
    executable: "/bin/check",
    args: [],
    cwd: ".",
    version: "1",
    environmentIdentity: hash,
    timeoutMs,
    maxOutputBytes: 100,
    readPaths: ["."],
  };
  const verification = {
    schema: "workflow-verification/v1",
    checks: [check],
    reviewConfigurationIdentity: hash,
  };
  const authorization = {
    schema: "workflow-authorization/v1",
    planIdentity: id(workflowPlanIdentity(plan)),
    planRevision: 1,
    workspaceIdentity: id(workflowWorkspaceIdentity(workspace)),
    readPaths: ["src"],
    writePaths: ["src"],
    writablePaths: ["src"],
    commandReadPaths: ["."],
    commands: [{ executable: "/bin/check", args: [], cwd: "." }],
    disclosures: ["model"],
    modelRecipient: "model:1",
    expiresAt: null,
    verification,
    verificationIdentity: id(identityOf(verification.schema, verification)),
    isolation: "linux-bwrap",
    limits,
    decision,
    decisionRef: "host:1",
  };
  const execution = {
    schema: "workflow-execution/v1",
    planIdentity: authorization.planIdentity,
    planRevision: 1,
    workspaceIdentity: authorization.workspaceIdentity,
    authorizationIdentity: id(workflowAuthorizationIdentity(authorization)),
    status: "completed",
    stopReason: "done",
    usage: limits,
  };
  const observation = { spec: check, result: checkResult("passed", 0) };
  const evidence = {
    schema: "workflow-evidence/v1",
    executionIdentity: id(workflowExecutionIdentity(execution)),
    candidateIdentity: hash,
    checks: [observation] as const,
  };
  const report = {
    schema: "workflow-report/v1",
    executionIdentity: evidence.executionIdentity,
    evidenceIdentity: id(workflowEvidenceIdentity(evidence)),
    planIdentity: authorization.planIdentity,
    candidateIdentity: hash,
    reviewIdentity: hash,
    gateIdentity: hash,
    diff: "",
    quality: "passed",
    checks: "complete",
    enforcement: "eligible",
    unknowns: [],
  };
  return { plan, workspace, authorization, execution, evidence, report };
}

function checkResult(status: WorkflowCheckResult["status"], exitCode: number | null) {
  return { status, exitCode, stdout: "", stderr: "" };
}

describe("workflow execution records", () => {
  test("validates evidence read back from JSON against the approved numeric limits", () => {
    const chain = records("approved", -0);
    const evidence = JSON.parse(JSON.stringify(chain.evidence));
    expect(validateWorkflowRecordChain({ ...chain, evidence }).ok).toBe(true);
  });

  test("validates linked records and detects changed identities and revisions", () => {
    const r = records();
    expect(validateWorkflowRecordChain(r).ok).toBe(true);
    expect(validateWorkflowRecordChain({ ...r, plan: { ...plan, revision: 2 } }).ok).toBe(false);
    expect(
      validateWorkflowRecordChain({
        ...r,
        report: { ...r.report, candidateIdentity: `sha256:${"b".repeat(64)}` },
      }).ok,
    ).toBe(false);
    expect(
      workflowAuthorizationIdentity({ ...r.authorization, writePaths: ["other"] }),
    ).not.toEqual(workflowAuthorizationIdentity(r.authorization));
    for (const change of [
      { writablePaths: ["other"] },
      { modelRecipient: "model:2" },
      { expiresAt: "2030-01-01T00:00:00.000Z" },
    ]) {
      const changed = workflowAuthorizationIdentity({ ...r.authorization, ...change });
      expect(changed.ok).toBe(true);
      expect(changed).not.toEqual(workflowAuthorizationIdentity(r.authorization));
    }
    expect(
      workflowWorkspaceIdentity({
        ...r.workspace,
        files: [{ ...r.workspace.files[0], source: "committed" }],
      }),
    ).not.toEqual(workflowWorkspaceIdentity(r.workspace));
    for (const change of [
      { sourceIdentity: `sha256:${"b".repeat(64)}` },
      { gitIdentity: `sha256:${"b".repeat(64)}` },
      { rootIdentity: { dev: "1", ino: "3" } },
    ]) {
      expect(workflowWorkspaceIdentity({ ...r.workspace, ...change })).not.toEqual(
        workflowWorkspaceIdentity(r.workspace),
      );
      expect(
        validateWorkflowRecordChain({ ...r, workspace: { ...r.workspace, ...change } }).ok,
      ).toBe(false);
    }
    expect(
      validateWorkflowWorkspace({ ...r.workspace, rootIdentity: { dev: "1", ino: "not-an-inode" } })
        .ok,
    ).toBe(false);
    expect(
      validateWorkflowAuthorization({
        ...r.authorization,
        verification: {
          ...r.authorization.verification,
          reviewConfigurationIdentity: `sha256:${"b".repeat(64)}`,
        },
      }).ok,
    ).toBe(false);
    expect(validateWorkflowAuthorization({ ...r.authorization, modelRecipient: null }).ok).toBe(
      false,
    );
    expect(validateWorkflowAuthorization({ ...r.authorization, expiresAt: "not-a-date" }).ok).toBe(
      false,
    );
    const { spec, result } = r.evidence.checks[0];
    for (const change of [
      { id: "another" },
      { executable: "/bin/another" },
      { cwd: "elsewhere" },
      { args: ["extra"] },
      { version: "2" },
      { environmentIdentity: null },
      { timeoutMs: 1 },
      { maxOutputBytes: 1 },
      { readPaths: ["src"] },
    ]) {
      const evidence = { ...r.evidence, checks: [{ spec: { ...spec, ...change }, result }] };
      const report = { ...r.report, evidenceIdentity: id(workflowEvidenceIdentity(evidence)) };
      expect(validateWorkflowRecordChain({ ...r, evidence, report }).ok).toBe(false);
    }
    const excluded = {
      path: ".env",
      source: "unknown",
      excluded: true,
      exclusionReason: "sensitive",
      status: "unknown",
      contentIdentity: null,
      mode: null,
    };
    expect(validateWorkflowWorkspace({ ...r.workspace, files: [excluded] }).ok).toBe(true);
    expect(
      validateWorkflowWorkspace({ ...r.workspace, files: [{ ...excluded, contentIdentity: hash }] })
        .ok,
    ).toBe(false);
  });
  test("preflight applies the same permission constraints as the decision record", () => {
    const { decision, decisionRef, ...permission } = records().authorization;
    expect(validateWorkflowPermission(permission).ok).toBe(true);
    const scoped = {
      ...permission.verification,
      checks: permission.verification.checks.map((check) => ({ ...check, readPaths: ["src"] })),
    };
    for (const change of [
      { readPaths: ["src", "src"] },
      { commandReadPaths: ["src"], verification: null, verificationIdentity: null },
      { commandReadPaths: [], verification: null, verificationIdentity: null },
      { verification: scoped, verificationIdentity: id(identityOf(scoped.schema, scoped)) },
      { verificationIdentity: null },
      { commands: [] },
      { limits: { ...limits, commandTimeMs: 1 } },
    ]) {
      const proposed = { ...permission, ...change };
      const preflight = validateWorkflowPermission(proposed);
      if (preflight.ok) throw new Error("Expected permission preflight to reject the proposal");
      expect(validateWorkflowAuthorization({ ...proposed, decision, decisionRef })).toEqual(
        preflight,
      );
    }
    expect(
      validateWorkflowPermission({
        ...permission,
        commands: [],
        commandReadPaths: [],
        verification: null,
        verificationIdentity: null,
      }).ok,
    ).toBe(true);
    expect(validateWorkflowPermission({ ...permission, decision, decisionRef }).ok).toBe(false);
  });
  test("validates directory paths and binds their modes in the workspace identity", () => {
    const { workspace } = records();
    const directory = { path: "src", mode: 0o750 };
    for (const directories of [
      [directory, directory],
      [{ ...directory, path: "../src" }],
      [{ ...directory, path: "." }],
      [{ ...directory, path: "src/a" }],
      [{ ...directory, mode: 0o10000 }],
    ])
      expect(validateWorkflowWorkspace({ ...workspace, directories }).ok).toBe(false);
    const changed = workflowWorkspaceIdentity({
      ...workspace,
      directories: [{ ...directory, mode: 0o700 }],
    });
    expect(changed.ok).toBe(true);
    expect(changed).not.toEqual(workflowWorkspaceIdentity(workspace));
  });
  test("rejects work under a denied decision even when every identity matches", () => {
    const denied = validateWorkflowRecordChain(records("denied"));
    expect(denied.ok).toBe(false);
    if (!denied.ok)
      expect(denied.issues.map((item) => item.path)).toEqual([
        "$.execution.status",
        "$.execution.usage",
        "$.evidence.candidateIdentity",
        "$.evidence.checks",
        "$.report",
      ]);
  });
  test("retains denied stops with elapsed time and checks that never started", () => {
    const r = records("denied");
    const execution = {
      ...r.execution,
      status: "cancelled",
      stopReason: "host denied execution",
      usage: {
        totalTimeMs: 1,
        commandTimeMs: 0,
        modelCalls: 0,
        actions: 0,
        commands: 0,
        outputBytes: 0,
      },
    };
    const executionIdentity = id(workflowExecutionIdentity(execution));
    const evidence = {
      ...r.evidence,
      executionIdentity,
      candidateIdentity: null,
      checks: [{ spec: r.evidence.checks[0].spec, result: checkResult("not_started", null) }],
    };
    const report = {
      ...r.report,
      executionIdentity,
      evidenceIdentity: id(workflowEvidenceIdentity(evidence)),
      candidateIdentity: null,
      reviewIdentity: null,
      gateIdentity: null,
      quality: "unknown",
      checks: "incomplete",
      enforcement: "ineligible",
      unknowns: ["execution denied"],
    };
    expect(validateWorkflowRecordChain({ ...r, execution, evidence, report }).ok).toBe(true);
  });
  test("rejects traversal, duplicate files, inconsistent deletion and malformed identities", () => {
    const r = records();
    expect(
      validateWorkflowWorkspace({
        ...r.workspace,
        files: [{ ...r.workspace.files[0], path: "../secret" }],
      }).ok,
    ).toBe(false);
    expect(
      validateWorkflowWorkspace({
        ...r.workspace,
        files: [r.workspace.files[0], r.workspace.files[0]],
      }).ok,
    ).toBe(false);
    expect(
      validateWorkflowWorkspace({
        ...r.workspace,
        files: [{ ...r.workspace.files[0], status: "deleted" }],
      }).ok,
    ).toBe(false);
    expect(validateWorkflowAuthorization({ ...r.authorization, planIdentity: "invalid" }).ok).toBe(
      false,
    );
    expect(
      validateWorkflowAuthorization({
        ...r.authorization,
        commands: [{ executable: "x", args: [], cwd: "../outside" }],
      }).ok,
    ).toBe(false);
    expect(
      validateWorkflowAuthorization({ ...r.authorization, limits: { ...limits, readBytes: 100 } })
        .ok,
    ).toBe(false);
    expect(
      validateWorkflowAuthorization({ ...r.authorization, limits: { ...limits, inputBytes: 100 } })
        .ok,
    ).toBe(false);
    expect(
      validateWorkflowAuthorization({ ...r.authorization, limits: { ...limits, writeBytes: 100 } })
        .ok,
    ).toBe(false);
  });
  test("keeps failures and unavailable evidence distinct from completion", () => {
    const r = records();
    for (const [exitCode, valid] of [
      [null, false],
      [0, false],
      [1, true],
    ] as const) {
      const failed = {
        ...r.evidence,
        checks: [{ spec: r.evidence.checks[0].spec, result: checkResult("failed", exitCode) }],
      };
      expect(validateWorkflowEvidence(failed).ok).toBe(valid);
      const report = {
        ...r.report,
        evidenceIdentity: id(identityOf(failed.schema, failed)),
        quality: "failed",
        enforcement: "ineligible",
      };
      expect(validateWorkflowRecordChain({ ...r, evidence: failed, report }).ok).toBe(valid);
    }
    expect(
      validateWorkflowEvidence({
        ...r.evidence,
        checks: [{ spec: r.evidence.checks[0].spec, result: checkResult("passed", 1) }],
      }).ok,
    ).toBe(false);
    expect(validateWorkflowReport({ ...r.report, checks: "incomplete" }).ok).toBe(false);
    const evidence = {
      ...r.evidence,
      checks: [{ spec: r.evidence.checks[0].spec, result: checkResult("unavailable", null) }],
    };
    const report = {
      ...r.report,
      evidenceIdentity: id(workflowEvidenceIdentity(evidence)),
      quality: "unknown",
      checks: "incomplete",
      enforcement: "unknown",
      unknowns: ["check unavailable"],
    };
    expect(validateWorkflowRecordChain({ ...r, evidence, report }).ok).toBe(true);
    expect(
      validateWorkflowRecordChain({ ...r, evidence, report: { ...report, checks: "complete" } }).ok,
    ).toBe(false);
  });
  test("retains a pre-candidate stop and not-started checks without granting eligibility", () => {
    const r = records();
    const evidence = {
      ...r.evidence,
      candidateIdentity: null,
      checks: [{ spec: r.evidence.checks[0].spec, result: checkResult("not_started", null) }],
    };
    const report = {
      ...r.report,
      candidateIdentity: null,
      evidenceIdentity: id(workflowEvidenceIdentity(evidence)),
      quality: "unknown",
      checks: "incomplete",
      enforcement: "unknown",
      unknowns: ["candidate not created"],
    };
    expect(validateWorkflowRecordChain({ ...r, evidence, report }).ok).toBe(true);
    expect(
      validateWorkflowReport({
        ...report,
        quality: "passed",
        checks: "complete",
        enforcement: "eligible",
        unknowns: [],
      }).ok,
    ).toBe(false);
    expect(
      validateWorkflowRecordChain({
        ...r,
        evidence,
        report: { ...report, candidateIdentity: hash },
      }).ok,
    ).toBe(false);
    expect(
      validateWorkflowEvidence({
        ...evidence,
        checks: evidence.checks.map(({ spec, result }) => ({
          spec,
          result: { ...result, stdout: "output" },
        })),
      }).ok,
    ).toBe(false);
  });
  test("validates shared check schemas at both boundaries", () => {
    const { authorization, evidence } = records();
    const { spec, result } = evidence.checks[0];
    for (const change of [
      { args: ["x\0"] },
      { executable: "x\0" },
      { cwd: ".." },
      { readPaths: ["a//b"] },
      { timeoutMs: -1 },
      { environmentIdentity: "invalid" },
    ]) {
      const invalid = { ...spec, ...change };
      const verification = { ...authorization.verification, checks: [invalid] };
      expect(validateWorkflowCheckSpec(invalid).ok).toBe(false);
      expect(
        validateWorkflowEvidence({ ...evidence, checks: [{ spec: invalid, result }] }).ok,
      ).toBe(false);
      expect(
        validateWorkflowAuthorization({
          ...authorization,
          verification,
          verificationIdentity: id(identityOf(verification.schema, verification)),
        }).ok,
      ).toBe(false);
    }
    expect(validateWorkflowEvidence({ ...evidence, checks: [{ ...spec, ...result }] }).ok).toBe(
      false,
    );
    for (const status of ["cancelled", "timed_out", "truncated", "unavailable", "not_started"]) {
      expect(validateWorkflowCheckResult({ ...result, status, exitCode: null }).ok).toBe(true);
      expect(validateWorkflowCheckResult({ ...result, status }).ok).toBe(false);
    }
  });

  function draftFrom(chain: WorkflowRecordChain) {
    const { authorizationIdentity: _auth, ...execution } = chain.execution;
    const { executionIdentity: _exec, ...evidence } = chain.evidence;
    const { executionIdentity: _reportExec, evidenceIdentity: _evidence, ...report } = chain.report;
    return { ...chain, execution, evidence, report };
  }

  test("builds detached records with the same links as the individual identity functions", () => {
    const original = validateWorkflowRecordChain(records());
    if (!original.ok) throw new Error(JSON.stringify(original.issues));
    const draft = draftFrom(original.value);
    expect(validateWorkflowRecordChain(draft).ok).toBe(false);
    const built = buildWorkflowRecordChain(draft);
    expect(built).toEqual(original);
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    draft.execution.usage.commands++;
    draft.report.unknowns.push("later mutation");
    expect(built.value.execution.usage.commands).toBe(limits.commands);
    expect(built.value.report.unknowns).toEqual([]);
    expect(validateWorkflowRecordChain(built.value)).toEqual(built);
  });

  test("the builder checks source data, explicit bindings and denied decisions", () => {
    const original = validateWorkflowRecordChain(records());
    if (!original.ok) throw new Error(JSON.stringify(original.issues));
    const chain = original.value;
    const check = chain.evidence.checks[0];
    if (!check) throw new Error("missing test evidence");
    const badResult = { ...check, result: { ...check.result, exitCode: 1 } };
    expect(
      buildWorkflowRecordChain({ ...chain, evidence: { ...chain.evidence, checks: [badResult] } })
        .ok,
    ).toBe(false);
    const wrongLink = { ...chain.execution, authorizationIdentity: hash };
    expect(buildWorkflowRecordChain({ ...chain, execution: wrongLink }).ok).toBe(false);
    const denied = records("denied");
    const deniedRead = validateWorkflowRecordChain(denied);
    expect(deniedRead.ok).toBe(false);
    const draft = draftFrom(chain);
    expect(
      buildWorkflowRecordChain({
        ...draft,
        authorization: { ...draft.authorization, decision: "denied" },
      }),
    ).toEqual(deniedRead);
  });

  test("reads source records once and returns the detached, validated chain", () => {
    const r = records();
    let reads = 0;
    const checked = validateWorkflowRecordChain({
      ...r,
      get evidence() {
        if (++reads !== 1) throw new Error("evidence was read twice");
        return r.evidence;
      },
    });
    if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
    r.evidence.checks[0].spec.readPaths.push("elsewhere");
    expect(checked.value.evidence.checks[0]?.spec.readPaths).toEqual(["."]);
    expect(validateWorkflowRecordChain(checked.value).ok).toBe(true);
  });
});
