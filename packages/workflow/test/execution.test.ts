import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { JsonValue, ModelPort, ModelResponse, SandboxPort } from "@lorelum/judge-runtime";
import {
  ControlledExecutionSession,
  discoverWorkspace,
  type ExecutionPermission,
  PlanningSession,
  type VerificationConfiguration,
  verificationIdentity,
} from "../src/index.js";

async function confirmedPlan() {
  const task = {
    schema: "lorelum.judge.task-contract/v1" as const,
    id: "task",
    taskClass: "test",
    text: "Edit file",
    acceptance: [{ id: "a", text: "Edit", source: { origin: "user" as const, ref: "s" } }],
  };
  const sources = [
    {
      id: "s",
      kind: "user" as const,
      locator: "request",
      version: "1",
      content: "Edit",
      status: "available" as const,
    },
  ];
  const plan = new PlanningSession("plan", { task, sources });
  let revision = 0;
  const model: ModelPort = {
    async generate() {
      return {
        kind: "structured",
        value: {
          schema: "workflow-plan/v1",
          id: "plan",
          revision: ++revision,
          task,
          sources,
          goal: "Edit",
          scope: ["file"],
          steps: [{ id: "step", description: "Edit", acceptanceIds: ["a"] }],
          checks: [{ id: "check", description: "Inspect", acceptanceIds: ["a"] }],
          nonGoals: ["delivery"],
          missing: [],
          conflicts: [],
        } as unknown as JsonValue,
      };
    },
  };
  const generate = () =>
    plan.generate({
      model,
      runId: "plan",
      signal: new AbortController().signal,
      disclosureIdentity: plan.grantModelDisclosure(model),
    });
  const proposal = await generate();
  if (!proposal.ok) throw new Error("planning failed");
  const confirmed = plan.confirm(
    proposal.value.identity,
    proposal.value.revision,
    "test:confirm-file-edit-plan",
  );
  expect(confirmed.ok && confirmed.value.operationAuthorized === false).toBe(true);
  return { plan, proposal: proposal.value, generate };
}

const linux = process.platform === "linux" ? describe : describe.skip;
linux("controlled execution", () => {
  test("dirty and untracked files are reviewed and edits stay in a private copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-project-"));
    let copy: string | null = null;
    let cancelledCopy: string | null = null;
    let modeCopy: string | null = null;
    let limitedCopy: string | null = null;
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(root, "file.txt"), "base");
      await chmod(join(root, "file.txt"), 0o644);
      await mkdir(join(root, "work"));
      await chmod(join(root, "work"), 0o1755);
      await writeFile(join(root, "work", "script.txt"), "script");
      await chmod(join(root, "work", "script.txt"), 0o644);
      git("add", "file.txt", "work/script.txt");
      git("commit", "-m", "initial");
      await writeFile(join(root, "file.txt"), "dirty");
      await writeFile(join(root, "secret.txt"), "secret");
      const workspace = await discoverWorkspace(root, [
        { path: "secret.txt", reason: "sensitive" },
      ]);
      expect(workspace.candidates.find((item) => item.path === "file.txt")?.origin).toBe(
        "modified",
      );
      expect(workspace.candidates.find((item) => item.path === "secret.txt")?.status).toBe(
        "excluded",
      );
      const { plan, proposal, generate } = await confirmedPlan();
      const session = new ControlledExecutionSession(plan, workspace);
      const permission = session.propose({
        planIdentity: proposal.identity,
        planRevision: proposal.revision,
        workspaceIdentity: workspace.identity,
        readPaths: ["file.txt"],
        commandReadPaths: [],
        writePaths: ["file.txt"],
        writablePaths: [],
        commands: [],
        disclosures: ["plan", "file-content"],
        modelRecipient: "test-model",
        limits: {
          totalTimeMs: 30000,
          commandTimeMs: 1000,
          modelCalls: 3,
          actions: 3,
          commands: 1,
          outputBytes: 10000,
        },
        expiresAt: Date.now() + 30000,
        isolation: "bubblewrap-no-network",
      });
      let sandboxRuns = 0;
      const sandbox: SandboxPort = {
        async run() {
          sandboxRuns++;
          throw new Error("unexpected sandbox call");
        },
      };
      const unauthorizedCommand = {
        executable: "/bin/true",
        args: [],
        cwd: ".",
        root: "/",
        writablePaths: ["etc"],
      };
      const maliciousSession = new ControlledExecutionSession(plan, workspace);
      expect(() =>
        maliciousSession.propose({
          ...permission.permission,
          commands: [unauthorizedCommand],
        }),
      ).toThrow("unknown fields");
      for (const invalid of [
        { readPaths: ["file.txt", "file.txt"] },
        { writePaths: ["file.txt", "file.txt"] },
        { writablePaths: ["work", "work"] },
        { commandReadPaths: [".", "."] },
        { disclosures: ["plan", "plan"] as const },
      ]) {
        expect(() => maliciousSession.propose({ ...permission.permission, ...invalid })).toThrow(
          TypeError,
        );
      }
      expect(sandboxRuns).toBe(0);
      expect(await readFile(join(root, "file.txt"), "utf8")).toBe("dirty");
      let calls = 0;
      const implementer: ModelPort = {
        async generate() {
          calls++;
          return {
            kind: "structured",
            value:
              calls === 1
                ? {
                    type: "write",
                    path: "file.txt",
                    expectedIdentity: `sha256:${createHash("sha256").update("dirty").digest("hex")}`,
                    content: "changed",
                  }
                : { type: "done" },
          };
        },
      };
      const checker = () => ({ verdicts: [] });
      const configuration: VerificationConfiguration = {
        checks: [],
        review: {
          input: { definition: {}, method: { kind: "program", checker: { id: "host-checker" } } },
          ports: { checker },
        },
      };
      const checkerSession = new ControlledExecutionSession(plan, workspace);
      const checkerPermission = checkerSession.propose(
        { ...permission.permission, verificationIdentity: verificationIdentity(configuration) },
        configuration,
      );
      expect(() =>
        checkerSession.authorize(checkerPermission.identity, implementer, "decision"),
      ).toThrow();
      expect(() =>
        checkerSession.authorize(checkerPermission.identity, implementer, "decision", () => ({
          verdicts: [],
        })),
      ).toThrow();
      expect(() =>
        checkerSession.authorize(checkerPermission.identity, implementer, "decision", checker),
      ).not.toThrow();
      checkerSession.revoke();
      session.authorize(permission.identity, implementer, "user-decision-1");
      const result = await session.implement({
        model: implementer,
        sandbox,
        runId: "run",
        signal: new AbortController().signal,
      });
      copy = result.workspaceRoot;
      expect(result.status).toBe("failed");
      expect(result.records).toBeDefined();
      expect(await readFile(join(root, "file.txt"), "utf8")).toBe("dirty");
      expect(copy).not.toBeNull();
      expect(await readFile(join(copy!, "file.txt"), "utf8")).toBe("changed");
      expect(calls).toBe(2);
      expect(result.reason).toContain("verification");
      const failureReport = result.report as { diff: string; unknowns: string[] };
      expect(failureReport.diff).toContain("-dirty");
      expect(failureReport.diff).toContain("+changed");
      expect(failureReport.unknowns).not.toContain("diff unavailable");

      const nextWorkspace = await discoverWorkspace(root, [
        { path: "secret.txt", reason: "sensitive" },
      ]);
      const controller = new AbortController();
      const doneModel: ModelPort = {
        async generate() {
          return { kind: "structured", value: { type: "done" } };
        },
      };
      const checkConfiguration: VerificationConfiguration = {
        checks: [
          {
            id: "check",
            version: null,
            environmentIdentity: null,
            executable: "/bin/true",
            args: [],
            cwd: ".",
            readPaths: ["."],
            timeoutMs: 1000,
            maxOutputBytes: 1000,
          },
        ],
        review: {
          input: { definition: {}, method: { kind: "program", checker: { id: "host-checker" } } },
          ports: { checker },
        },
      };
      const cancelledSession = new ControlledExecutionSession(plan, nextWorkspace);
      const cancelledPermission = cancelledSession.propose(
        {
          ...permission.permission,
          workspaceIdentity: nextWorkspace.identity,
          commandReadPaths: ["."],
          commands: [{ executable: "/bin/true", args: [], cwd: "." }],
          disclosures: ["plan", "file-content", "command-output", "review"],
          verificationIdentity: verificationIdentity(checkConfiguration),
        },
        checkConfiguration,
      );
      cancelledSession.authorize(
        cancelledPermission.identity,
        doneModel,
        "decision-cancelled",
        checker,
      );
      const cancelled = await cancelledSession.implement({
        model: doneModel,
        runId: "cancel-after-check",
        signal: controller.signal,
        sandbox: {
          async run() {
            controller.abort();
            return {
              status: "completed",
              exitCode: 1,
              stdout: "known failure",
              stderr: "failure output",
            };
          },
        },
      });
      cancelledCopy = cancelled.workspaceRoot;
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.evidence?.checks[0]?.status).toBe("failed");
      expect(cancelled.evidence?.checks[0]?.exitCode).toBe(1);
      expect(cancelled.evidence?.checks[0]?.stdout).toBe("known failure");
      expect(cancelled.evidence?.review).toBeNull();
      const cancelledReport = cancelled.report as {
        checks: string;
        quality: string;
        unknowns: string[];
      };
      expect(cancelledReport.quality).toBe("unknown");
      expect(cancelledReport.unknowns).toContain("review unavailable");
      const modeWorkspace = await discoverWorkspace(root, [
        { path: "secret.txt", reason: "sensitive" },
      ]);
      const modeSession = new ControlledExecutionSession(plan, modeWorkspace);
      const modePermission = modeSession.propose({
        ...permission.permission,
        workspaceIdentity: modeWorkspace.identity,
        commandReadPaths: ["."],
        writablePaths: ["work"],
        commands: [{ executable: "/bin/chmod", args: ["+x", "work/script.txt"], cwd: "." }],
        disclosures: ["plan", "command-output"],
      });
      let modeCalls = 0;
      const modeModel: ModelPort = {
        async generate() {
          modeCalls++;
          return {
            kind: "structured",
            value: modeCalls === 1 ? { type: "command", index: 0 } : { type: "done" },
          };
        },
      };
      modeSession.authorize(modePermission.identity, modeModel, "decision-mode");
      const modeResult = await modeSession.implement({
        model: modeModel,
        runId: "mode-only",
        signal: new AbortController().signal,
        sandbox: {
          async run(request) {
            await chmod(join(request.root, "work", "script.txt"), 0o755);
            return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
          },
        },
      });
      modeCopy = modeResult.workspaceRoot;
      const modeReport = modeResult.report as { diff: string };
      expect(modeReport.diff).toContain("old mode 644");
      expect(modeReport.diff).toContain("new mode 755");
      const limitedWorkspace = await discoverWorkspace(root, [
        { path: "secret.txt", reason: "sensitive" },
      ]);
      const limitedSession = new ControlledExecutionSession(plan, limitedWorkspace);
      const limitedPermission = limitedSession.propose({
        ...modePermission.permission,
        workspaceIdentity: limitedWorkspace.identity,
      });
      let limitedCalls = 0;
      const limitedModel: ModelPort = {
        async generate() {
          limitedCalls++;
          return {
            kind: "structured",
            value: limitedCalls === 1 ? { type: "command", index: 0 } : { type: "done" },
          };
        },
      };
      limitedSession.authorize(limitedPermission.identity, limitedModel, "decision-large");
      const limitedResult = await limitedSession.implement({
        model: limitedModel,
        runId: "diagnostic-limit",
        signal: new AbortController().signal,
        sandbox: {
          async run(request) {
            await writeFile(
              join(request.root, "work", "large.bin"),
              Buffer.alloc(4 * 1024 * 1024 + 1),
            );
            return { status: "completed", exitCode: 0, stdout: "", stderr: "" };
          },
        },
      });
      limitedCopy = limitedResult.workspaceRoot;
      const limitedReport = limitedResult.report as { diff: string; unknowns: string[] };
      expect(limitedReport.diff).toBe("");
      expect(
        limitedReport.unknowns.some(
          (item) => item.includes("diff unavailable") && item.includes("limit"),
        ),
      ).toBe(true);
      expect(limitedCalls).toBe(2);
      expect(
        workspace.candidates.find((item) => item.path === "secret.txt")?.contentIdentity,
      ).toBeNull();

      const staleWorkspace = await discoverWorkspace(root, [
        { path: "secret.txt", reason: "sensitive" },
      ]);
      const staleSession = new ControlledExecutionSession(plan, staleWorkspace);
      const stalePermission = staleSession.propose(permission.permission);
      staleSession.authorize(
        stalePermission.identity,
        implementer,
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
      const stale = await staleSession.implement({
        model: implementer,
        sandbox,
        runId: "stale-confirmation",
        signal: new AbortController().signal,
      });
      expect(stale.status).toBe("cancelled");
      expect(stale.workspaceRoot).toBeNull();
      expect(stale.usage.modelCalls).toBe(0);
      expect(stale.records).toMatchObject({
        plan: proposal.plan,
        authorization: { planIdentity: proposal.identity, planRevision: proposal.revision },
        execution: { status: "cancelled", planIdentity: proposal.identity },
      });
      expect(sandboxRuns).toBe(0);
    } finally {
      if (limitedCopy) await rm(limitedCopy, { recursive: true, force: true });
      if (modeCopy) await rm(modeCopy, { recursive: true, force: true });
      if (cancelledCopy) await rm(cancelledCopy, { recursive: true, force: true });
      if (copy) await rm(copy, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
});

linux("execution deadlines", () => {
  let root: string;
  let copy: string | null = null;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "workflow-deadlines-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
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
  async function fixture() {
    const { plan, proposal } = await confirmedPlan();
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
                evidence: [{ evidenceId: "check-1", role: "primary" }],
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
            if (stop === "cancelled") queueMicrotask(() => controller.abort());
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
              return { status: "completed", exitCode: 0, stdout: "checked", stderr: "" };
            },
          },
        });
        copy = result.workspaceRoot;
        expect(hungSignal?.aborted).toBe(true);
        expect(result.status).toBe(stop);
        expect(result.usage.modelCalls).toBe(stage === "implementation" ? 1 : 2);
        expect(result.records).toMatchObject({ execution: { status: stop } });
        if (stage === "review") expect(result.evidence?.checks[0]?.stdout).toBe("checked");
        const usage = { ...result.usage };
        if (stop === "timed_out") late.reject(new Error("late fixture rejection"));
        else late.resolve({ kind: "structured", value: { type: "command", index: 0 } });
        await setImmediate();
        expect(result.usage).toEqual(usage);
        expect(result.observations).toEqual([]);
      }, 10000);
    }
    test(`preserves a ${stage} command timeout and its output`, async () => {
      const { session, permission } = await fixture();
      const model: ModelPort = {
        async generate() {
          return {
            kind: "structured",
            value: stage === "review" ? { type: "done" } : { type: "command", index: 0 },
          };
        },
      };
      const verification = stage === "review" ? llmReview(model) : undefined;
      const proposal = session.propose(
        {
          ...permission,
          ...(verification ? { verificationIdentity: verificationIdentity(verification) } : {}),
        },
        verification,
      );
      session.authorize(proposal.identity, model, "decision:fixture");
      const result = await session.implement({
        model,
        signal: new AbortController().signal,
        runId: "command-timeout",
        sandbox: {
          async run() {
            return { status: "timed_out", exitCode: null, stdout: "partial", stderr: "" };
          },
        },
      });
      copy = result.workspaceRoot;
      expect(result.status).toBe("timed_out");
      expect(result.usage.modelCalls).toBe(1);
      expect(result.records).toMatchObject({ execution: { status: "timed_out" } });
      if (stage === "review") {
        expect(result.evidence?.checks[0]).toMatchObject({
          status: "timed_out",
          stdout: "partial",
        });
      } else {
        expect(result.observations[0]).toMatchObject({ status: "timed_out", stdout: "partial" });
      }
    });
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
