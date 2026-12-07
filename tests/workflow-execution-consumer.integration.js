import assert from "node:assert/strict";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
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
    const generate = async (runId) => {
      const preview = plan.previewModelDisclosure(model);
      const grant = plan.authorizeModelDisclosure(model, preview.identity);
      assert.equal(grant.ok, true);
      const outcome = await plan.generate({
        model,
        disclosureIdentity: grant.value,
        runId,
        signal,
      });
      assert.equal(outcome.ok, true);
      return outcome.value;
    };
    const draft = await generate("initial");
    const session = new ControlledExecutionSession(plan, workspace);
    const confirm = (revision) =>
      plan.confirm(revision.identity, revision.revision, "test:confirm");
    const propose = (revision, command = contentCommand, overrides = {}) => {
      const verification = contentVerification(command);
      const permission = contentEditPermission(revision, workspace, command, verification);
      return session.propose({ ...permission, ...overrides }, verification);
    };
    const authorize = (proposal) =>
      session.authorize(proposal.identity, implementer, "test:authorize", checker);
    let result;
    const implement = async (sandbox) => {
      result = await session.implement({
        model: implementer,
        sandbox,
        runId: "implementation",
        signal,
      });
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
      try {
        await result?.removeWorkspace?.();
      } finally {
        await session.close();
      }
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
  assert.equal(sandboxCalls, 0);
}

const authorizationRequired = /Independent permission and matching disclosure recipient required/;
const stalePlan = /Plan or workspace is not current/;

describe("controlled execution consumer", { skip: process.platform !== "linux" }, () => {
  test("an unconfirmed draft cannot propose or execute", () =>
    expectBlocked(async ({ draft, propose, implement }, sandbox) => {
      assert.equal(draft.eligible, false);
      assert.throws(() => propose(draft), stalePlan);
      await assert.rejects(implement(sandbox), authorizationRequired);
    }));

  test("a confirmed revision cannot authorize an earlier draft", () =>
    expectBlocked(async ({ draft, generate, confirm, propose, implement }, sandbox) => {
      const revised = await generate("adjusted");
      assert.equal(confirm(revised).ok, true);
      assert.throws(() => propose(draft), stalePlan);
      await assert.rejects(implement(sandbox), authorizationRequired);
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
      assert.equal(draft.plan.conflicts[0]?.id, "candidate-content");
      const confirmation = confirm(draft);
      assert.equal(confirmation.ok, false);
      assert.equal(confirmation.error.kind, "state");
      assert.throws(() => propose(draft), stalePlan);
      await assert.rejects(implement(sandbox), authorizationRequired);
    }, model);
  });

  test("confirmation and a permission proposal still require execution authorization", () =>
    expectBlocked(async ({ draft, confirm, propose, implement }, sandbox) => {
      assert.equal(confirm(draft).ok, true);
      propose(draft);
      await assert.rejects(implement(sandbox), authorizationRequired);
    }));

  test("authorized implementation cannot read outside its approved file list", () =>
    expectBlocked(async ({ draft, confirm, propose, authorize, implement }, sandbox) => {
      assert.equal(confirm(draft).ok, true);
      authorize(propose(draft, contentCommand, { readPaths: [] }));
      const result = await implement(sandbox);
      assert.equal(result.status, "failed");
      assert.match(result.reason, /Read or disclosure not authorized/);
    }));

  async function runCheck(command, inspectResult, afterCheck) {
    await withSession(async ({ controller, draft, confirm, propose, authorize, implement }) => {
      assert.equal(confirm(draft).ok, true);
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
      assert.ok(runnerRoot);
      assert.notEqual(runnerRoot, result.workspaceRoot);
      await assert.rejects(lstat(runnerRoot), { code: "ENOENT" });
      assert.equal(await readFile(join(result.workspaceRoot, "app.txt"), "utf8"), expectedContent);
      inspectResult(result);
    });
  }

  test("a real nonzero exit supplies failure evidence to the gate", { timeout: 120000 }, () =>
    runCheck({ ...contentCommand, args: ["missing.txt"] }, (result) => {
      const check = result.records.evidence.checks[0];
      assert.equal(check.spec.id, "verify");
      assert.equal(check.result.status, "failed");
      assert.ok(check.result.exitCode > 0);
      assert.equal(result.evidence.gate.value.decision.qualityOutcome, "fail");
      assert.equal(result.records.report.enforcement, "ineligible");
    }),
  );

  test(
    "an unavailable command leaves the verdict insufficient and quality indeterminate",
    { timeout: 120000 },
    () =>
      runCheck({ ...contentCommand, executable: "/workspace/missing-check" }, (result) => {
        const check = result.records.evidence.checks[0].result;
        assert.equal(check.status, "unavailable");
        assert.equal(check.exitCode, null);
        assert.equal(
          result.evidence.review.value.execution.attempts[0].run.verdicts[0].verdict,
          "insufficient",
        );
        assert.equal(result.evidence.gate.value.decision.qualityOutcome, "indeterminate");
        assert.equal(result.records.report.enforcement, "ineligible");
      }),
  );

  test(
    "cancellation after the real check preserves the observation and stops review",
    { timeout: 120000 },
    () =>
      runCheck(
        contentCommand,
        (result) => {
          assert.equal(result.status, "cancelled");
          const check = result.evidence.checks[0].result;
          assert.equal(check.status, "passed");
          assert.equal(check.stdout, expectedContent);
          assert.equal(result.evidence.review, null);
        },
        (controller) => controller.abort(),
      ),
  );
});
