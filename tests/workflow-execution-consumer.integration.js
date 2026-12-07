import { describe, expect, test } from "bun:test";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ControlledExecutionSession, PlanningSession } from "@lorelum/judge-workflow";
import { createBubblewrapSandbox } from "@lorelum/runtime-bubblewrap";
import {
  checker,
  contentCommand,
  contentEditPermission,
  contentVerification,
  expectedContent,
  implementer,
  planner,
  premises,
  withExampleWorkspace,
} from "./workflow-execution-inputs.js";

async function withSession(run, model = planner) {
  const controller = new AbortController();
  const { signal } = controller;
  return withExampleWorkspace(signal, async (workspace) => {
    const plan = new PlanningSession("consumer-plan", premises);
    const disclosureIdentity = plan.grantModelDisclosure(model);
    const generate = async (runId) => {
      const outcome = await plan.generate({ model, disclosureIdentity, runId, signal });
      expect(outcome.ok).toBe(true);
      return outcome.value;
    };
    const session = new ControlledExecutionSession(plan, workspace);
    const draft = await generate("initial");
    const confirm = (revision) =>
      plan.confirm(revision.identity, revision.revision, "test:confirm");
    const propose = (revision, command = contentCommand, overrides = {}) => {
      const verification = contentVerification(command);
      const permission = contentEditPermission(revision, workspace, command, verification);
      return session.propose({ ...permission, ...overrides }, verification);
    };
    const authorize = (proposal) =>
      session.authorize(proposal.identity, implementer, "test:authorize", checker);
    let workspaceRoot;
    const implement = async (sandbox) => {
      const result = await session.implement({
        model: implementer,
        sandbox,
        runId: "implementation",
        signal,
      });
      workspaceRoot = result.workspaceRoot;
      return result;
    };
    try {
      return await run({
        controller,
        plan,
        draft,
        generate,
        confirm,
        propose,
        authorize,
        implement,
      });
    } finally {
      session.revoke();
      if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
}

async function expectBlocked(run, model) {
  let sandboxCalls = 0;
  const sandbox = {
    async run() {
      sandboxCalls++;
      throw new Error("blocked execution reached the sandbox");
    },
  };
  await withSession((session) => run(session, sandbox), model);
  expect(sandboxCalls).toBe(0);
}

const authorizationRequired = "Independent permission and matching disclosure recipient required";
const stalePlan = "Plan or workspace is not current";

describe.skipIf(process.platform !== "linux")("controlled execution consumer", () => {
  test("an unconfirmed draft cannot propose or execute", () =>
    expectBlocked(async ({ draft, propose, implement }, sandbox) => {
      expect(draft.eligible).toBe(false);
      expect(() => propose(draft)).toThrow(stalePlan);
      await expect(implement(sandbox)).rejects.toThrow(authorizationRequired);
    }));

  test("a confirmed revision cannot authorize an earlier draft", () =>
    expectBlocked(async ({ draft, generate, confirm, propose, implement }, sandbox) => {
      const revised = await generate("adjusted");
      expect(confirm(revised).ok).toBe(true);
      expect(() => propose(draft)).toThrow(stalePlan);
      await expect(implement(sandbox)).rejects.toThrow(authorizationRequired);
    }));

  test("unresolved conflicts block confirmation and execution", () => {
    const model = {
      async generate(request) {
        const response = await planner.generate(request);
        response.value.conflicts = [
          {
            id: "candidate-content",
            description: "The user must resolve conflicting requirements",
            sourceIds: ["request"],
          },
        ];
        return response;
      },
    };
    return expectBlocked(async ({ draft, confirm, propose, implement }, sandbox) => {
      expect(draft.plan.conflicts[0]?.id).toBe("candidate-content");
      expect(confirm(draft)).toMatchObject({ ok: false, error: { kind: "state" } });
      expect(() => propose(draft)).toThrow(stalePlan);
      await expect(implement(sandbox)).rejects.toThrow(authorizationRequired);
    }, model);
  });

  test("confirmation and a permission proposal still require execution authorization", () =>
    expectBlocked(async ({ draft, confirm, propose, implement }, sandbox) => {
      expect(confirm(draft).ok).toBe(true);
      propose(draft);
      await expect(implement(sandbox)).rejects.toThrow(authorizationRequired);
    }));

  test("authorized implementation cannot read outside its approved file list", () =>
    expectBlocked(async ({ draft, confirm, propose, authorize, implement }, sandbox) => {
      expect(confirm(draft).ok).toBe(true);
      authorize(propose(draft, contentCommand, { readPaths: [] }));
      const result = await implement(sandbox);
      expect(result.status).toBe("failed");
      expect(result.reason).toContain("Read or disclosure not authorized");
    }));

  async function runCheck(command, inspectResult, afterCheck) {
    await withSession(async ({ controller, draft, confirm, propose, authorize, implement }) => {
      expect(confirm(draft).ok).toBe(true);
      authorize(propose(draft, command));
      const sandbox = createBubblewrapSandbox();
      let runnerRoot;
      const result = await implement({
        async run(request) {
          runnerRoot = request.root;
          const observation = await sandbox.run(request);
          afterCheck?.(controller);
          return observation;
        },
      });
      expect(runnerRoot).toBeDefined();
      expect(runnerRoot).not.toBe(result.workspaceRoot);
      await expect(lstat(runnerRoot)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(result.workspaceRoot, "app.txt"), "utf8")).toBe(expectedContent);
      inspectResult(result);
    });
  }

  test(
    "a real nonzero exit supplies failure evidence to the gate",
    () =>
      runCheck({ ...contentCommand, args: ["missing.txt"] }, (result) => {
        const check = result.records.evidence.checks[0];
        expect(check.spec.id).toBe("verify");
        expect(check.result.status).toBe("failed");
        expect(check.result.exitCode).toBeGreaterThan(0);
        expect(result.evidence.gate.value.decision.qualityOutcome).toBe("fail");
        expect(result.records.report.enforcement).toBe("ineligible");
      }),
    120000,
  );

  test(
    "an unavailable command leaves the verdict insufficient and quality indeterminate",
    () =>
      runCheck({ ...contentCommand, executable: "/workspace/missing-check" }, (result) => {
        expect(result.records.evidence.checks[0].result).toMatchObject({
          status: "unavailable",
          exitCode: null,
        });
        expect(result.evidence.review.value.execution.attempts[0].run.verdicts[0].verdict).toBe(
          "insufficient",
        );
        expect(result.evidence.gate.value.decision.qualityOutcome).toBe("indeterminate");
        expect(result.records.report.enforcement).toBe("ineligible");
      }),
    120000,
  );

  test(
    "cancellation after the real check preserves the observation and stops review",
    () =>
      runCheck(
        contentCommand,
        (result) => {
          expect(result.status).toBe("cancelled");
          expect(result.evidence.checks[0].result).toMatchObject({
            status: "passed",
            stdout: expectedContent,
          });
          expect(result.evidence.review).toBeNull();
        },
        (controller) => controller.abort(),
      ),
    120000,
  );
});
