import { validateWorkflowRecordChain } from "@lorelum/judge-protocol";
import { ControlledExecutionSession, PlanningSession } from "@lorelum/judge-workflow";
import { createBubblewrapSandbox } from "@lorelum/runtime-bubblewrap";
import { assert } from "./shared.js";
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

/** Revise and confirm a plan, grant execution permission, then inspect the independent check. */
export async function runWorkflowExecution() {
  if (process.platform !== "linux") {
    return { status: "unsupported", reason: "bubblewrap requires Linux" };
  }
  const signal = new AbortController().signal;
  return withExampleWorkspace(signal, async (workspace) => {
    const plan = new PlanningSession("execution-plan", premises);
    const initialPreview = plan.previewModelDisclosure(planner);
    const initialGrant = plan.authorizeModelDisclosure(planner, initialPreview.identity);
    assert(initialGrant.ok, "initial planning disclosure must be authorized");
    const draft = await plan.generate({
      model: planner,
      disclosureIdentity: initialGrant.value,
      signal,
      runId: "initial",
    });
    assert(draft.ok && !draft.value.eligible, "initial plan must await confirmation");
    const instructions = "Preserve the user's untracked file";
    const revisionPreview = plan.previewModelDisclosure(planner, instructions);
    const revisionGrant = plan.authorizeModelDisclosure(planner, revisionPreview.identity);
    assert(revisionGrant.ok, "revision disclosure must be authorized");
    const revised = await plan.generate({
      model: planner,
      disclosureIdentity: revisionGrant.value,
      signal,
      runId: "adjusted",
      instructions,
    });
    assert(revised.ok, "revision must produce a plan for review");
    const confirmed = plan.confirm(
      revised.value.identity,
      revised.value.revision,
      "consumer:confirm-revised-plan",
    );
    assert(
      confirmed.ok && !confirmed.value.operationAuthorized,
      "confirmation only approves the plan",
    );

    const session = new ControlledExecutionSession(plan, workspace);
    let result;
    try {
      const verification = contentVerification(contentCommand);
      const permission = contentEditPermission(
        revised.value,
        workspace,
        contentCommand,
        verification,
      );
      const proposal = session.propose(permission, verification);
      session.authorize(
        proposal.identity,
        implementer,
        "consumer:authorize-content-check",
        checker,
      );
      const events = [];
      result = await session.implement({
        model: implementer,
        sandbox: createBubblewrapSandbox(),
        runId: "implementation",
        signal,
        onEvent: (event) => events.push(event),
      });
      assert(
        events.some(
          (event) =>
            event.kind === "write" && event.stage === "result" && event.status === "completed",
        ),
        "the actual completed write must be observable",
      );
      assert(
        events.some((event) => event.kind === "check" && event.stage === "result"),
        "the actual independent check result must be observable",
      );
      const terminal = events.at(-1);
      assert(
        terminal?.kind === "terminal" && terminal.status === result.status,
        "the terminal event must match the execution result",
      );
      assert(result.status === "completed", `controlled execution failed: ${result.reason}`);
      assert(
        result.records && validateWorkflowRecordChain(result.records).ok,
        "invalid record chain",
      );
      const { evidence, report } = result.records;
      const check = evidence.checks.find(({ spec }) => spec.id === "verify")?.result;
      assert(
        check?.status === "passed" && check.stdout === expectedContent,
        "candidate check failed",
      );
      assert(
        report.diff.includes(expectedContent.trimEnd()),
        "report must show the candidate edit",
      );
      const gate = result.evidence?.gate;
      assert(gate?.ok && gate.value.decision.qualityOutcome === "pass", "content review must pass");
      assert(
        gate.value.reasons.includes("calibration_unavailable"),
        "gate must explain advisory status",
      );
      assert(report.enforcement === "ineligible", "uncalibrated gate must remain advisory");
      return {
        status: result.status,
        check: check.status,
        quality: gate.value.decision.qualityOutcome,
        enforcementEligibility: gate.value.enforcementEligibility,
      };
    } finally {
      try {
        await result?.removeWorkspace?.();
      } finally {
        await session.close();
      }
    }
  });
}
