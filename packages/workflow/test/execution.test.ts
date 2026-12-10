import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { validateWorkflowRecordChain } from "@lorelum/judge-protocol";
import type { ModelPort, ModelRequest, ModelResponse, SandboxPort } from "@lorelum/judge-runtime";
import { runEvidenceReview } from "../src/evidence-review.js";
import { finalizeExecution } from "../src/execution-finalizer.js";
import { capturePermissionRecord, captureWorkspaceRecord } from "../src/execution-records.js";
import * as candidate from "../src/frozen-candidate.js";
import {
  ControlledExecutionSession,
  discoverWorkspace,
  type ExecutionLifecycleEvent,
  type ExecutionPermission,
  type VerificationConfiguration,
  verificationIdentity,
  workflowCheckEvidenceId,
} from "../src/index.js";
import * as workspace from "../src/workspace.js";
import { enforcedGate } from "./calibration-fixture.js";
import {
  actionModel,
  confirmedPlan,
  type ExecutionFixture,
  executionFixture,
} from "./execution-fixture.js";
import { authorize, generateWithDisclosure } from "./planning-fixture.js";

const linux = process.platform === "linux" ? describe : describe.skip;
linux("controlled execution", () => {
  let root: string;
  let fixture: ExecutionFixture;
  let copy: string | null;
  const command = { executable: "/bin/true", args: [], cwd: "." };
  const checker = () => ({ verdicts: [] });
  const programReview = {
    input: {
      definition: {},
      method: { kind: "program" as const, checker: { id: "host-checker" } },
    },
    ports: { checker },
  };
  const approvedCheck = {
    ...command,
    id: "check",
    version: null,
    environmentIdentity: null,
    readPaths: ["."],
    timeoutMs: 1000,
    maxOutputBytes: 1000,
  };
  const unexpectedRun = mock(async () => {
    throw new Error("unexpected sandbox call");
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "workflow-project-"));
    copy = null;
    unexpectedRun.mockClear();
    fixture = await executionFixture(root);
  });
  afterEach(async () => {
    await fixture.session.close();
    if (copy) await rm(copy, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  async function implement(
    model: ModelPort,
    sandbox: SandboxPort = { run: unexpectedRun },
    signal = new AbortController().signal,
    onEvent?: (event: ExecutionLifecycleEvent) => void,
  ) {
    const result = await fixture.session.implement({
      model,
      sandbox,
      runId: "run",
      signal,
      ...(onEvent ? { onEvent } : {}),
    });
    copy = result.workspaceRoot;
    return result;
  }

  function authorizeCommand() {
    const command = { executable: "/bin/chmod", args: ["+x", "work/script.txt"], cwd: "." };
    const proposal = fixture.session.propose({
      ...fixture.permission,
      commandReadPaths: ["."],
      writablePaths: ["work"],
      commands: [command],
      disclosures: ["plan", "command-output"],
    });
    const model = actionModel({ type: "command", index: 0 }, { type: "done" });
    fixture.session.authorize(proposal.identity, model, "decision:command");
    return model;
  }

  test("releases the workspace reader when a JS caller omits the execution signal", async () => {
    const model = authorizeCommand();
    const close = spyOn(workspace, "closeWorkspaceReview");
    try {
      const options = { model, sandbox: { run: unexpectedRun }, runId: "bad-input" };
      // @ts-expect-error The JavaScript consumer did not supply a signal.
      await expect(fixture.session.implement(options)).rejects.toThrow();
      expect(close).toHaveBeenCalledTimes(1);
      expect(unexpectedRun).not.toHaveBeenCalled();
    } finally {
      close.mockRestore();
    }
  });

  test("discovers dirty tracked files and excludes untracked sensitive files", () => {
    const { candidates } = fixture.workspace;
    expect(candidates.find((item) => item.path === "file.txt")?.origin).toBe("modified");
    expect(candidates.find((item) => item.path === "secret.txt")).toMatchObject({
      status: "excluded",
      contentIdentity: null,
    });
  });

  test("rejects command fields outside the approved shape before authorization", async () => {
    const { session, permission } = fixture;
    const invalid = { ...command, root: "/", writablePaths: ["etc"] };
    expect(() =>
      session.propose({ ...permission, commandReadPaths: ["."], commands: [invalid] }),
    ).toThrow("unknown fields");
    await expect(implement(actionModel())).rejects.toThrow();
    expect(unexpectedRun).not.toHaveBeenCalled();
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("dirty");
  });

  test("rejects duplicate permission paths and disclosures", () => {
    const { session, permission } = fixture;
    for (const duplicate of [
      { readPaths: ["file.txt", "file.txt"] },
      { writePaths: ["file.txt", "file.txt"] },
      { writablePaths: ["work", "work"] },
      { commandReadPaths: [".", "."] },
      { disclosures: ["plan", "plan"] as const },
    ]) {
      expect(() => session.propose({ ...permission, ...duplicate })).toThrow(TypeError);
    }
  });

  test("rejects unsupported sandbox read scopes when proposing a command", () => {
    for (const commandReadPaths of [[], ["file.txt"], [".", "work"]]) {
      expect(() =>
        fixture.session.propose({
          ...fixture.permission,
          commandReadPaths,
          commands: [command],
          disclosures: ["plan", "command-output"],
        }),
      ).toThrow();
    }
  });

  test("rejects a verification check outside the proposed sandbox read scope", () => {
    const configuration: VerificationConfiguration = {
      checks: [{ ...approvedCheck, readPaths: ["file.txt"] }],
      review: programReview,
    };
    expect(() =>
      fixture.session.propose(
        {
          ...fixture.permission,
          commandReadPaths: ["."],
          commands: [command],
          disclosures: ["plan", "file-content", "command-output", "review"],
          verificationIdentity: verificationIdentity(configuration),
        },
        configuration,
      ),
    ).toThrow();
  });

  test("requires explicit authorization of the exact program checker", () => {
    const configuration: VerificationConfiguration = {
      checks: [approvedCheck],
      review: programReview,
    };
    const { session, permission } = fixture;
    const proposal = session.propose(
      {
        ...permission,
        commands: [command],
        commandReadPaths: ["."],
        disclosures: ["plan", "file-content", "command-output", "review"],
        verificationIdentity: verificationIdentity(configuration),
      },
      configuration,
    );
    const model = actionModel();
    expect(() => session.authorize(proposal.identity, model, "decision")).toThrow();
    expect(() =>
      session.authorize(proposal.identity, model, "decision", () => ({ verdicts: [] })),
    ).toThrow();
    expect(() => session.authorize(proposal.identity, model, "decision", checker)).not.toThrow();
    session.revoke();
  });

  test("keeps edits private and reports their diff when verification is missing", async () => {
    const model = actionModel(
      {
        type: "write",
        path: "file.txt",
        expectedIdentity: `sha256:${createHash("sha256").update("dirty").digest("hex")}`,
        content: "changed",
      },
      { type: "done" },
    );
    const { session, permission } = fixture;
    session.authorize(session.propose(permission).identity, model, "user-decision-1");
    const events: ExecutionLifecycleEvent[] = [];
    const result = await implement(model, undefined, undefined, (event) => events.push(event));
    expect(events.filter((event) => event.kind === "write").map((event) => event.stage)).toEqual([
      "proposed",
      "authorization",
      "started",
      "result",
    ]);
    expect(events.find((event) => event.kind === "write" && event.stage === "result")?.status).toBe(
      "completed",
    );
    expect(events.at(-1)).toMatchObject({ kind: "terminal", status: "failed" });
    expect(result.status).toBe("failed");
    expect(result.reasonCode).toBe("verification_unavailable");
    expect(result.usage.modelCalls).toBe(2);
    expect(unexpectedRun).not.toHaveBeenCalled();
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("dirty");
    if (!result.workspaceRoot) throw new Error("Expected a private workspace");
    expect(await readFile(join(result.workspaceRoot, "file.txt"), "utf8")).toBe("changed");
    const report = result.records?.report;
    if (!report) throw new Error("Expected the execution record chain");
    expect(report.diff).toContain("-dirty");
    expect(report.diff).toContain("+changed");
    expect(report.unknowns).not.toContain("diff unavailable");
    expect(result.diff).toEqual({ status: "available", text: report.diff });
  });

  test("a sandbox error mentioning a changed workspace is not a precondition failure", async () => {
    const result = await implement(authorizeCommand(), {
      async run() {
        throw new Error("changed workspace");
      },
    });
    expect(result.reason).toBe("changed workspace");
    expect(result.reasonCode).toBe("error_or_unavailable");
    expect(result.records?.execution.stopReason).toBe("error_or_unavailable");
    expect(result.records?.report.unknowns).toContain("error_or_unavailable");
    expect(JSON.stringify(result.records)).not.toContain("changed workspace");
  });

  test.each([
    ["read denied", { type: "read", path: "secret.txt" }, "authorization_denied"],
    [
      "stale contents",
      { type: "write", path: "file.txt", expectedIdentity: null, content: "new" },
      "precondition_changed",
    ],
    ["next model call exceeds limit", { type: "read", path: "file.txt" }, "budget_or_timeout"],
    ["done at limit", { type: "done" }, "verification_unavailable"],
  ] as const)("classifies %s at its guard", async (_, action, expected) => {
    const { session, permission } = fixture;
    const model = actionModel(action);
    const proposal = session.propose({
      ...permission,
      limits: { ...permission.limits, modelCalls: 1 },
    });
    session.authorize(proposal.identity, model, "decision:guard");
    const result = await implement(model);
    expect(result.usage.modelCalls).toBe(1);
    expect(result.reasonCode).toBe(expected);
    expect(result.records?.execution.stopReason).toBe(expected);
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("dirty");
  });

  for (const kind of ["model", "command"] as const) {
    test.each(["allowed", "started", "expiry"] as const)(
      `${kind} metering and starts match dispatch on %s`,
      async (stop) => {
        const { session, permission } = fixture;
        const order: string[] = [];
        const model: ModelPort =
          kind === "command"
            ? authorizeCommand()
            : {
                async generate() {
                  order.push("port");
                  return { kind: "structured", value: { type: "done" } };
                },
              };
        if (kind === "model")
          session.authorize(session.propose(permission).identity, model, "decision:dispatch");
        const controller = new AbortController();
        let terminalReason: ExecutionLifecycleEvent["reason"];
        const now = spyOn(Date, "now");
        try {
          const result = await session.implement({
            model,
            sandbox: {
              async run({ signal }) {
                order.push("port");
                await Promise.resolve();
                return signal.aborted
                  ? { status: "cancelled", exitCode: null, stdout: "", stderr: "" }
                  : { status: "exited", exitCode: 0, stdout: "", stderr: "" };
              },
            },
            signal: controller.signal,
            runId: "dispatch",
            authorizeModelCall: async () => true,
            onEvent(event) {
              if (event.kind === "terminal") terminalReason = event.reason;
              if (event.kind !== kind) return;
              order.push(event.status);
              if (event.status === stop) controller.abort();
              if (event.status === "allowed" && stop === "expiry")
                now.mockReturnValue(permission.expiresAt);
            },
          });
          copy = result.workspaceRoot;
          expect(result.status).toBe("cancelled");
          expect(terminalReason).toBe(stop === "expiry" ? "expired" : "revoked");
          expect(result.reasonCode).toBe(stop === "expiry" ? "expired" : "cancelled_or_revoked");
          expect(result.usage[kind === "model" ? "modelCalls" : "commands"]).toBe(
            stop === "started" ? 1 : 0,
          );
          expect(order).toEqual([
            "proposed",
            "allowed",
            ...(stop === "started" ? ["port", "started"] : []),
            "cancelled",
          ]);
        } finally {
          now.mockRestore();
        }
      },
    );
  }

  function authorizeCheck() {
    const model = actionModel({ type: "done" });
    const configuration: VerificationConfiguration = {
      checks: [approvedCheck],
      review: programReview,
    };
    const { session, permission } = fixture;
    const proposal = session.propose(
      {
        ...permission,
        commandReadPaths: ["."],
        commands: [command],
        disclosures: ["plan", "file-content", "command-output", "review"],
        verificationIdentity: verificationIdentity(configuration),
      },
      configuration,
    );
    session.authorize(proposal.identity, model, "decision:check", checker);
    return model;
  }

  test.each([
    ["allowed", "not_started"],
    ["inner expiry", "not_started"],
    ["started", "cancelled"],
    ["sync throw", "unavailable"],
    ["success", "passed"],
  ] as const)(
    "counts and announces the underlying check dispatch on %s",
    async (scenario, checkStatus) => {
      const model = authorizeCheck();
      const order: string[] = [];
      const controller = new AbortController();
      const now = spyOn(Date, "now");
      try {
        const result = await implement(
          model,
          {
            run({ signal }) {
              order.push("port");
              if (scenario === "sync throw") throw new Error("sandbox failed to launch");
              return Promise.resolve().then(() =>
                signal.aborted
                  ? { status: "cancelled", exitCode: null, stdout: "", stderr: "" }
                  : { status: "exited", exitCode: 0, stdout: "", stderr: "" },
              );
            },
          },
          controller.signal,
          (event) => {
            if (event.kind !== "check") return;
            order.push(event.status);
            if (event.status === scenario) controller.abort();
            if (event.status === "allowed" && scenario === "inner expiry") {
              // Pass the evidence guard after "allowed", then expire inside the budgeted runner.
              const { expiresAt } = fixture.permission;
              now.mockReturnValue(expiresAt).mockReturnValueOnce(expiresAt - 1);
            }
          },
        );
        const dispatched = checkStatus !== "not_started";
        expect(order).toEqual([
          "proposed",
          "allowed",
          ...(dispatched
            ? ["port", "started", checkStatus === "passed" ? "completed" : checkStatus]
            : []),
        ]);
        expect(result.usage.commands).toBe(Number(dispatched));
        expect(result.evidence?.usage.commands).toBe(Number(dispatched));
        expect(result.evidence?.checks[0]?.result.status).toBe(checkStatus);
      } finally {
        now.mockRestore();
      }
    },
  );

  test("retains an exited check's output when the sandbox cancels synchronously", async () => {
    const controller = new AbortController();
    const model = authorizeCheck();
    const events: ExecutionLifecycleEvent[] = [];
    const result = await implement(
      model,
      {
        async run() {
          controller.abort();
          return {
            status: "exited",
            exitCode: 1,
            stdout: "known failure",
            stderr: "failure output",
          };
        },
      },
      controller.signal,
      (event) => events.push(event),
    );
    expect(events).toContainEqual({
      kind: "check",
      id: "check",
      stage: "result",
      status: "failed",
    });
    expect(events.at(-1)).toMatchObject({ kind: "terminal", status: "cancelled" });
    expect(result.status).toBe("cancelled");
    const check = {
      spec: approvedCheck,
      result: { status: "failed", exitCode: 1, stdout: "known failure", stderr: "failure output" },
    };
    expect(result.evidence?.checks[0]).toMatchObject(check);
    expect(result.records?.evidence.checks[0]).toMatchObject(check);
    expect(result.detailReport?.checks[0]).toMatchObject(check);
    expect(result.evidence?.review).toBeNull();
    expect(result.records?.report.quality).toBe("unknown");
    expect(result.records?.report.unknowns).toContain("review unavailable");
  });

  test("includes mode-only changes in the failure diff", async () => {
    const result = await implement(authorizeCommand(), {
      async run(request) {
        await chmod(join(request.root, "work", "script.txt"), 0o755);
        return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.records?.report.diff).toContain("old mode 644");
    expect(result.records?.report.diff).toContain("new mode 755");
  });

  test("marks the diff unavailable when the diagnostic byte limit is exceeded", async () => {
    const result = await implement(authorizeCommand(), {
      async run(request) {
        await writeFile(join(request.root, "work", "large.bin"), Buffer.alloc(4 * 1024 * 1024 + 1));
        return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.usage.modelCalls).toBe(2);
    expect(result.diff).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("limit"),
    });
    expect(result.records?.report.diff).toBe("");
    expect(result.records?.report.unknowns).toContain("diff unavailable");
  });

  test("excludes failure diff inspection from recorded execution time", async () => {
    const model = actionModel({ type: "done" });
    const { session, permission } = fixture;
    session.authorize(session.propose(permission).identity, model, "decision:diagnostic");
    const inspect = candidate.collectFailureDiff;
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const diagnostic = spyOn(candidate, "collectFailureDiff").mockImplementationOnce((...args) => {
      clock.mockReturnValue(permission.limits.totalTimeMs + 1);
      return inspect(...args);
    });
    try {
      const result = await implement(model);
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(result.diff.status).toBe("available");
      expect(result.status).toBe("failed");
      expect(result.usage.totalTimeMs).toBe(0);
      expect(result.records?.execution.usage).toEqual(result.usage);
    } finally {
      diagnostic.mockRestore();
      clock.mockRestore();
    }
  });

  test("returns the collected diff even when the records cannot be linked", () => {
    const { proposal, workspace, permission } = fixture;
    const captured = captureWorkspaceRecord(workspace);
    const approved = capturePermissionRecord(permission, captured.identity, null);
    const diff = { status: "available" as const, text: "-dirty\n+changed" };
    const result = finalizeExecution({
      plan: proposal.plan,
      authorization: { ...approved, decision: "approved", decisionRef: "test:approve" },
      workspaceRecord: { ...captured, identity: proposal.identity },
      workspaceRoot: null,
      removeWorkspace: null,
      usage: {
        totalTimeMs: 0,
        commandTimeMs: 0,
        modelCalls: 1,
        actions: 1,
        commands: 0,
        outputBytes: 0,
      },
      cleanupErrors: [],
      observations: [],
      terminal: {
        status: "failed",
        reasonCode: "verification_unavailable",
        reason: "independent verification unavailable",
      },
      diff,
    });
    expect(result.status).toBe("failed");
    expect(result.records).toBeUndefined();
    expect(result.reason).toContain("record");
    expect(result.diff).toEqual(diff);
  });

  test("changing the authorized planning temperature blocks an existing execution grant", async () => {
    const { session, plan, permission, planningModel } = fixture;
    const config = { model: "planner", temperature: 0 };
    const draft = await generateWithDisclosure(plan, {
      model: planningModel,
      config,
      runId: "configured-plan",
      signal: new AbortController().signal,
    });
    if (!draft.ok) throw new Error("expected configured plan");
    const { identity, revision } = draft.value;
    expect(plan.confirm(identity, revision, "test:confirm-configured-plan").ok).toBe(true);
    const model = actionModel({ type: "done" });
    const proposal = session.propose({
      ...permission,
      planIdentity: identity,
      planRevision: revision,
    });
    session.authorize(proposal.identity, model, "test:approve-before-config-change");

    config.temperature = 1;
    authorize(plan, { model: planningModel, config });
    const result = await implement(model);
    expect(result.status).toBe("cancelled");
    expect(result.reasonCode).toBe("precondition_changed");
    expect(result.usage.modelCalls).toBe(0);
    expect(result.workspaceRoot).toBeNull();
  });

  test("cancels an authorization bound to a revoked and replaced plan", async () => {
    const { session, plan, permission, generate, proposal } = fixture;
    const model = actionModel();
    session.authorize(
      session.propose(permission).identity,
      model,
      "test:approve-before-revocation",
    );
    plan.revokeModelDisclosure();
    expect(plan.review()).toMatchObject({
      status: "invalidated",
      eligible: false,
      decision: { action: "confirm", hostDecisionRef: "test:confirm-file-edit-plan" },
    });
    const replacement = await generate();
    if (!replacement.ok) throw new Error("replacement proposal failed");
    expect(replacement.value.revision).toBe(proposal.revision + 1);
    expect(replacement.value.identity).not.toBe(proposal.identity);
    const result = await implement(model);
    expect(result.status).toBe("cancelled");
    expect(result.workspaceRoot).toBeNull();
    expect(result.usage.modelCalls).toBe(0);
    expect(result.records).toMatchObject({
      plan: proposal.plan,
      authorization: { planIdentity: proposal.identity, planRevision: proposal.revision },
      execution: { status: "cancelled", planIdentity: proposal.identity },
    });
    expect(result.diff.status).toBe("unavailable");
    expect(unexpectedRun).not.toHaveBeenCalled();
  });
});

linux("execution deadlines", () => {
  let root: string;
  let copy: string | null = null;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "workflow-deadlines-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    await writeFile(join(root, "reviewed.txt"), "checked\n");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
  });
  afterEach(async () => {
    if (copy) await rm(copy, { recursive: true, force: true });
    copy = null;
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const command = { executable: "/bin/true", cwd: ".", args: [] };
  const checks = [
    {
      ...command,
      id: "check",
      version: null,
      environmentIdentity: null,
      readPaths: ["."],
      timeoutMs: 10,
      maxOutputBytes: 100,
    },
  ];
  async function fixture(confirmed?: Pick<ExecutionFixture, "plan" | "proposal">) {
    const { plan, proposal } = confirmed ?? (await confirmedPlan());
    const workspace = await discoverWorkspace(root, []);
    const permission: ExecutionPermission = {
      planIdentity: proposal.identity,
      planRevision: proposal.revision,
      workspaceIdentity: workspace.identity,
      readPaths: [],
      commandReadPaths: ["."],
      writePaths: [],
      writablePaths: [],
      commands: [command],
      disclosures: ["plan", "command-output", "review"],
      modelRecipient: "fixture",
      limits: {
        totalTimeMs: 30000,
        commandTimeMs: 10,
        modelCalls: 2,
        actions: 2,
        commands: 1,
        outputBytes: 10000,
      },
      expiresAt: Date.now() + 60000,
      isolation: "bubblewrap-no-network",
    };
    return { session: new ControlledExecutionSession(plan, workspace), permission };
  }

  function llmReview(model: ModelPort): VerificationConfiguration {
    return {
      checks,
      review: {
        ports: { model },
        input: {
          definition: {
            schema: "lorelum.judge.measurement-definition/v2",
            id: "review",
            criteria: [
              {
                schema: "lorelum.judge.criterion/v1",
                id: "c",
                kind: "contract",
                description: "Check output",
                mandatory: true,
                source: { origin: "contract", ref: "a" },
                anchors: [
                  { verdict: "met", description: "satisfied" },
                  { verdict: "unmet", description: "unsatisfied" },
                ],
                evidence: [{ evidenceId: workflowCheckEvidenceId("check"), role: "primary" }],
              },
            ],
            metadata: [{ criterionId: "c", role: "decisive", covers: [], appliesTo: ["code"] }],
          },
          method: {
            kind: "llm",
            provider: { protocol: "openai.chat-completions/v1", adapterVersion: "1" },
            endpointIdentity: `sha256:${"a".repeat(64)}`,
            model: { provider: "fixture", name: "model" },
            decoding: { temperature: 0, seed: 1 },
          },
        },
      },
    };
  }

  const passingVerdict = {
    schema: "lorelum.judge.verdict/v1",
    criterionId: "c",
    verdict: "met",
    evidenceIds: [workflowCheckEvidenceId("check")],
  };
  const passingResponse = {
    kind: "message" as const,
    content: JSON.stringify({ verdicts: [passingVerdict] }),
  };

  test("rejecting an incomplete replacement leaves the approved checks runnable", async () => {
    const { session, permission } = await fixture(await confirmedPlan(["check", "unit"]));
    const model: ModelPort = {
      async generate({ runId }) {
        return runId === "implement"
          ? { kind: "structured", value: { type: "done" } }
          : passingResponse;
      },
    };
    const { review } = llmReview(model);
    const propose = (...ids: string[]) => {
      const verification = { checks: ids.map((id) => ({ ...checks[0]!, id })), review };
      return session.propose(
        {
          ...permission,
          limits: { ...permission.limits, commands: 3 },
          verificationIdentity: verificationIdentity(verification),
        },
        verification,
      );
    };
    try {
      session.authorize(propose("unit", "check").identity, model, "approve both checks");
      expect(() => propose("check")).toThrow("do not match the confirmed plan");
      expect(() => propose()).toThrow("do not match the confirmed plan");
      expect(() => propose("check", "unit", "extra")).toThrow("unknown plan check");
      expect(() => propose("check", "check")).toThrow("duplicate check id");
      const result = await session.implement({
        model,
        sandbox: {
          async run() {
            return { status: "exited", exitCode: 0, stdout: "checked", stderr: "" };
          },
        },
        runId: "implement",
        signal: new AbortController().signal,
      });
      copy = result.workspaceRoot;
      expect(result.status).toBe("completed");
      expect(result.usage.commands).toBe(2);
      expect(result.evidence?.checks.map(({ spec, result }) => [spec.id, result.status])).toEqual([
        ["unit", "passed"],
        ["check", "passed"],
      ]);
    } finally {
      await session.close();
    }
  });

  test.each(["disclosure", "provider"] as const)(
    "passive observation preserves dispatch, usage and results across a Judge timeout during %s",
    async (pending) => {
      const confirmed = await confirmedPlan();
      const expiresAt = Date.now() + 60000;
      const elapsed = spyOn(performance, "now").mockReturnValue(0);
      async function run(onEvent?: (event: ExecutionLifecycleEvent) => void) {
        const { session, permission } = await fixture(confirmed);
        const calls: Record<string, unknown>[] = [];
        const late = Promise.withResolvers<void>();
        let attemptSignal: AbortSignal | undefined;
        let sequence = 0;
        const model: ModelPort = {
          async generate({ signal, ...request }) {
            calls.push({ model: request, aborted: signal.aborted });
            if (request.runId === "implementation")
              return { kind: "structured", value: { type: "done" } };
            if (request.stepIndex === 0) {
              attemptSignal = signal;
              await late.promise;
            }
            return passingResponse;
          },
        };
        const { review } = llmReview(model);
        const verification = {
          checks,
          review: {
            input: { ...review.input, id: "independent", repetitions: 2, timeoutMs: 50 },
            ports: {
              model,
              clock: { now: () => new Date(0) },
              nextId: (prefix: string) => `${prefix}-${++sequence}`,
            },
          },
        };
        const approval = session.propose(
          {
            ...permission,
            expiresAt,
            limits: { ...permission.limits, modelCalls: 3 },
            verificationIdentity: verificationIdentity(verification),
          },
          verification,
        );
        session.authorize(approval.identity, model, "decision:compare");
        const { removeWorkspace, workspaceRoot, ...result } = await session.implement({
          model,
          signal: new AbortController().signal,
          runId: "implementation",
          ...(onEvent ? { onEvent } : {}),
          ...(pending === "disclosure"
            ? {
                async authorizeModelCall(id: string, { signal, ...request }: ModelRequest) {
                  calls.push({ approval: id, request });
                  if (request.runId === "independent" && request.stepIndex === 0) {
                    attemptSignal = signal;
                    await late.promise;
                  }
                  return true;
                },
              }
            : {}),
          sandbox: {
            async run({ root: _root, signal, ...request }) {
              calls.push({ sandbox: request, aborted: signal.aborted });
              return { status: "exited", exitCode: 0, stdout: "checked", stderr: "" };
            },
          },
        });
        try {
          expect(workspaceRoot).not.toBeNull();
          expect(attemptSignal?.aborted).toBe(true);
          const usage = { ...result.usage };
          late.resolve();
          await setImmediate();
          expect(result.usage).toEqual(usage);
          expect(result.usage.modelCalls).toBe(pending === "disclosure" ? 2 : 3);
          expect(calls.filter((call) => "model" in call)).toHaveLength(usage.modelCalls);
          expect(calls.filter((call) => "sandbox" in call)).toHaveLength(1);
          expect(result.evidence?.review).toMatchObject({
            ok: true,
            value: {
              completeness: "partial",
              execution: {
                attempts: [
                  { status: "failed", failure: { code: "timeout" } },
                  { status: "completed" },
                ],
              },
            },
          });
          expect(result.status).toBe("failed");
          return { calls, result };
        } finally {
          await removeWorkspace?.();
        }
      }
      try {
        const unobserved = await run();
        const events: ExecutionLifecycleEvent[] = [];
        const observed = await run((event) => events.push(event));
        const starts = events.filter(
          (event) => event.kind === "model" && event.stage === "started",
        );
        expect(starts).toHaveLength(unobserved.result.usage.modelCalls);
        expect(observed).toEqual(unobserved);
      } finally {
        elapsed.mockRestore();
      }
    },
  );

  test("preserves a partial independent review and fails the execution", async () => {
    const { session, permission } = await fixture();
    let calls = 0;
    const model: ModelPort = {
      async generate() {
        if (++calls === 1) return { kind: "structured", value: { type: "done" } };
        if (calls === 2) return passingResponse;
        throw new Error("provider unavailable");
      },
    };
    const verification = llmReview(model);
    const repeated = {
      ...verification,
      review: {
        ...verification.review,
        input: { ...verification.review.input, repetitions: 2 },
      },
    };
    const proposal = session.propose(
      {
        ...permission,
        limits: { ...permission.limits, modelCalls: 3 },
        verificationIdentity: verificationIdentity(repeated),
      },
      repeated,
    );
    session.authorize(proposal.identity, model, "decision:partial");
    const result = await session.implement({
      model,
      signal: new AbortController().signal,
      runId: "partial",
      sandbox: {
        async run() {
          return { status: "exited", exitCode: 0, stdout: "checked", stderr: "" };
        },
      },
    });
    copy = result.workspaceRoot;
    expect(result.evidence?.review).toMatchObject({ ok: true, value: { completeness: "partial" } });
    expect(result.status).toBe("failed");
    expect(result.reasonCode).toBe("verification_unavailable");
    expect(result.records?.execution.status).toBe("failed");
    expect(result.evidence?.enforcement).toBe("ineligible");
  });

  test.each([false, true])("settles review before cleanup (rejects: %s)", async (rejectCleanup) => {
    const { session, permission } = await fixture();
    const model = actionModel({ type: "done" });
    const checker = () => ({ verdicts: [passingVerdict] });
    const verification: VerificationConfiguration = {
      checks: checks.map((check) => ({
        ...check,
        version: "1",
        environmentIdentity: `sha256:${"b".repeat(64)}`,
      })),
      review: {
        input: {
          definition: llmReview(model).review.input.definition,
          method: { kind: "program", checker: { id: "checker", version: "1" } },
        },
        ports: { checker },
      },
    };
    const measured = await runEvidenceReview({
      ...verification,
      root,
      candidateIdentity: `sha256:${"a".repeat(64)}`,
      signal: new AbortController().signal,
      authorize() {},
      sandbox: {
        async run() {
          return { status: "exited", exitCode: 0, stdout: "checked", stderr: "" };
        },
      },
    });
    const { gate } = enforcedGate(measured, "c", workflowCheckEvidenceId("check"));
    const configuration = { ...verification, review: { ...verification.review, gate } };
    const proposal = session.propose(
      {
        ...permission,
        readPaths: ["reviewed.txt"],
        disclosures: [...permission.disclosures, "file-content"],
        verificationIdentity: verificationIdentity(configuration),
      },
      configuration,
    );
    session.authorize(proposal.identity, model, "decision:cleanup", checker);
    const close = workspace.closeWorkspaceReview;
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const cleanup = spyOn(workspace, "closeWorkspaceReview").mockImplementationOnce(
      async (review) => {
        await close(review);
        clock.mockReturnValue(permission.limits.totalTimeMs + 1);
        if (rejectCleanup) throw new Error("close rejected");
      },
    );
    try {
      let terminal: ExecutionLifecycleEvent | undefined;
      let cleanupCallsAtTerminal = 0;
      const result = await session.implement({
        model,
        signal: new AbortController().signal,
        runId: "cleanup",
        onEvent(event) {
          if (event.kind === "terminal") {
            terminal = event;
            cleanupCallsAtTerminal = cleanup.mock.calls.length;
          }
        },
        sandbox: {
          async run() {
            clock.mockReturnValue(7);
            return { status: "exited", exitCode: 0, stdout: "checked", stderr: "" };
          },
        },
      });
      copy = result.workspaceRoot;
      expect(result.status).toBe("completed");
      expect(result.reasonCode).toBeNull();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cleanupCallsAtTerminal).toBe(1);
      expect(terminal).toMatchObject({ kind: "terminal", stage: "result", status: result.status });
      expect(result.evidence?.review?.ok).toBe(true);
      expect(result.evidence?.stopReason).toBeNull();
      expect(result.usage.totalTimeMs).toBe(7);
      expect(result.detailReport?.totalUsage).toEqual(result.usage);
      const records = result.records;
      if (!records) throw new Error(result.reason);
      expect(records.execution).toMatchObject({ status: "completed", usage: result.usage });
      expect(records.report.enforcement).toBe("eligible");
      expect(records.report.unknowns).toEqual([]);
      expect(validateWorkflowRecordChain(records).ok).toBe(true);
      if (rejectCleanup) {
        const diagnostic = "Workspace cleanup failed: close rejected";
        expect(result.reason).toContain(diagnostic);
        expect(records.execution.stopReason).toBe("completed; cleanup unavailable");
      }
    } finally {
      cleanup.mockRestore();
      clock.mockRestore();
    }
  });

  for (const stage of ["implementation", "review"] as const) {
    for (const stop of ["cancelled", "timed_out"] as const) {
      test(`settles a hung ${stage} model when ${stop}`, async () => {
        const { session, permission } = await fixture();
        const late = Promise.withResolvers<ModelResponse>();
        const controller = new AbortController();
        let calls = 0;
        let hungSignal: AbortSignal | undefined;
        const model: ModelPort = {
          async generate(request) {
            calls++;
            if (stage === "review" && calls === 1)
              return { kind: "structured", value: { type: "done" } };
            hungSignal = request.signal;
            if (stop === "cancelled") controller.abort();
            return late.promise;
          },
        };
        const verification = stage === "review" ? llmReview(model) : undefined;
        const proposal = session.propose(
          {
            ...permission,
            ...(stop === "timed_out"
              ? { limits: { ...permission.limits, totalTimeMs: 2000 } }
              : {}),
            ...(verification ? { verificationIdentity: verificationIdentity(verification) } : {}),
          },
          verification,
        );
        session.authorize(proposal.identity, model, "decision:fixture");
        const result = await session.implement({
          model,
          signal: controller.signal,
          runId: "hung-model",
          sandbox: {
            async run() {
              return { status: "exited", exitCode: 0, stdout: "checked", stderr: "" };
            },
          },
        });
        copy = result.workspaceRoot;
        expect(hungSignal?.aborted).toBe(true);
        expect(result.status).toBe(stop);
        expect(result.reasonCode).toBe(
          stop === "timed_out" ? "budget_or_timeout" : "cancelled_or_revoked",
        );
        expect(result.usage.modelCalls).toBe(stage === "implementation" ? 1 : 2);
        expect(result.records).toMatchObject({ execution: { status: stop } });
        if (stage === "review") {
          expect(result.evidence?.checks[0]?.result.stdout).toBe("checked");
          expect(result.records?.evidence.checks[0]?.result.stdout).toBe("checked");
        }
        const usage = { ...result.usage };
        if (stop === "timed_out") late.reject(new Error("late fixture rejection"));
        else late.resolve({ kind: "structured", value: { type: "command", index: 0 } });
        await setImmediate();
        expect(result.usage).toEqual(usage);
        expect(result.observations).toEqual([]);
      }, 10000);
    }
    for (const status of ["timed_out", "cancelled", "truncated"] as const) {
      test(`preserves ${stage} command output when the sandbox reports ${status}`, async () => {
        const { session, permission } = await fixture();
        const model = actionModel(
          stage === "review" ? { type: "done" } : { type: "command", index: 0 },
        );
        const verification = stage === "review" ? llmReview(model) : undefined;
        const proposal = session.propose(
          {
            ...permission,
            ...(verification ? { verificationIdentity: verificationIdentity(verification) } : {}),
          },
          verification,
        );
        session.authorize(proposal.identity, model, "decision:fixture");
        const stopped = { status, exitCode: null, stdout: "partial", stderr: "diagnostic" };
        const result = await session.implement({
          model,
          signal: new AbortController().signal,
          runId: `command-${status}`,
          sandbox: {
            async run() {
              return stopped;
            },
          },
        });
        copy = result.workspaceRoot;
        if (status !== "truncated") {
          expect(result.status).toBe(status);
          expect(result.records?.execution.status).toBe(status);
          expect(result.usage.modelCalls).toBe(1);
        }
        if (stage === "review") {
          expect(result.evidence?.checks[0]?.result).toMatchObject(stopped);
          expect(result.records?.evidence.checks[0]?.result).toMatchObject(stopped);
        } else {
          expect(result.observations[0]).toMatchObject(stopped);
          if (status === "truncated") expect(result.status).toBe("failed");
        }
      });
    }
  }
});

test("workspace discovery rejects unsupported platforms", async () => {
  if (process.platform === "linux") return;
  const root = await mkdtemp(join(tmpdir(), "workflow-unsupported-"));
  try {
    await expect(discoverWorkspace(root, [])).rejects.toThrow("requires Linux");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
