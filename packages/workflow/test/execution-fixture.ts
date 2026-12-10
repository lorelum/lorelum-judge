import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JsonValue, ModelPort } from "@lorelum/judge-runtime";
import {
  ControlledExecutionSession,
  discoverWorkspace,
  type ExecutionPermission,
  type PlanningResult,
  PlanningSession,
  type PlanReview,
  type WorkspaceCandidateReview,
} from "../src/index.js";

export async function confirmedPlan(checkIds = ["check"]) {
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
          checks: checkIds.map((id) => ({ id, description: "Inspect", acceptanceIds: ["a"] })),
          nonGoals: ["delivery"],
          missing: [],
          conflicts: [],
        },
      };
    },
  };
  const generate = () => {
    const preview = plan.previewModelDisclosure(model);
    const grant = plan.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("planning disclosure authorization failed");
    return plan.generate({
      model,
      runId: "plan",
      signal: new AbortController().signal,
      disclosureIdentity: grant.value,
    });
  };
  const proposal = await generate();
  if (!proposal.ok) throw new Error("planning failed");
  const confirmed = plan.confirm(
    proposal.value.identity,
    proposal.value.revision,
    "test:confirm-file-edit-plan",
  );
  expect(confirmed.ok && confirmed.value.operationAuthorized === false).toBe(true);
  return { plan, proposal: proposal.value, generate, planningModel: model };
}

export function actionModel(...actions: JsonValue[]): ModelPort {
  return {
    async generate({ stepIndex }) {
      const value = actions[stepIndex];
      if (value === undefined) throw new Error(`Unexpected model step ${stepIndex}`);
      return { kind: "structured", value };
    },
  };
}

export interface ExecutionFixture {
  plan: PlanningSession;
  planningModel: ModelPort;
  proposal: PlanReview;
  generate: () => Promise<PlanningResult<PlanReview>>;
  workspace: WorkspaceCandidateReview;
  session: ControlledExecutionSession;
  permission: ExecutionPermission;
}

export async function executionFixture(root: string): Promise<ExecutionFixture> {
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
  const planning = await confirmedPlan();
  const workspace = await discoverWorkspace(root, [{ path: "secret.txt", reason: "sensitive" }]);
  const permission: ExecutionPermission = {
    planIdentity: planning.proposal.identity,
    planRevision: planning.proposal.revision,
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
  };
  return {
    ...planning,
    permission,
    workspace,
    session: new ControlledExecutionSession(planning.plan, workspace),
  };
}
