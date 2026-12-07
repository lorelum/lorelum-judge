import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { prepareReview } from "@lorelum/judge";
import {
  closeWorkspaceReview,
  discoverWorkspace,
  verificationIdentity,
  workflowCandidateEvidenceId,
  workflowCheckEvidenceId,
  workflowEvidenceView,
} from "@lorelum/judge-workflow";
import { assert, policyFor } from "./shared.js";

const exec = promisify(execFile);
const dirty = "dirty tracked content\n";
const untracked = "untracked user content\n";
export const expectedContent = "verified candidate content\n";
export const contentCommand = { executable: "/usr/bin/cat", args: ["app.txt"], cwd: "." };

/** Provide a reviewed Git project and check that the host's tracked and untracked work survives. */
export async function withExampleWorkspace(signal, run) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lorelum-consumer-"));
  const git = (...args) =>
    exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
  const status = async () =>
    (await git("status", "--porcelain=v1", "--untracked-files=all")).stdout;
  let workspace;
  try {
    await git("init", "-q");
    await git("config", "user.name", "Workflow example");
    await git("config", "user.email", "workflow@example.invalid");
    await writeFile(join(root, "app.txt"), "original committed content\n");
    await git("add", "app.txt");
    await git("commit", "-q", "--no-verify", "-m", "initial");
    await writeFile(join(root, "app.txt"), dirty);
    await writeFile(join(root, "notes.txt"), untracked);
    const originalStatus = await status();
    workspace = await discoverWorkspace(root, [], signal);
    assert(
      workspace.candidates.some((entry) => entry.path === "app.txt" && entry.origin === "modified"),
      "dirty tracked file must be discovered",
    );
    assert(
      workspace.candidates.some(
        (entry) => entry.path === "notes.txt" && entry.origin === "untracked",
      ),
      "untracked file must be discovered",
    );
    const outcome = await run(workspace);
    assert((await readFile(join(root, "app.txt"), "utf8")) === dirty, "tracked source changed");
    assert(
      (await readFile(join(root, "notes.txt"), "utf8")) === untracked,
      "untracked source changed",
    );
    assert((await status()) === originalStatus, "source Git state changed");
    return outcome;
  } finally {
    if (workspace) await closeWorkspaceReview(workspace);
    await rm(root, { recursive: true, force: true });
  }
}

const task = {
  schema: "lorelum.judge.task-contract/v1",
  id: "execution-task",
  taskClass: "code",
  text: "Update app.txt and verify its content",
};
export const premises = {
  task,
  sources: [
    {
      id: "request",
      kind: "user",
      locator: "request:1",
      version: "1",
      content: task.text,
      status: "available",
    },
  ],
};

export const planner = {
  async generate(request) {
    const input = JSON.parse(request.messages[1].content);
    return {
      kind: "structured",
      value: {
        schema: "workflow-plan/v1",
        id: input.id,
        revision: input.revision,
        sources: input.sources,
        task: {
          ...input.task,
          acceptance: [
            {
              id: "content",
              text: "Candidate contains verified content",
              source: { origin: "user", ref: "request" },
            },
          ],
        },
        goal: task.text,
        scope: ["app.txt"],
        steps: [
          {
            id: "edit",
            description: input.instructions || "Edit app.txt",
            acceptanceIds: ["content"],
          },
        ],
        checks: [
          { id: "verify", description: "Read app.txt with cat", acceptanceIds: ["content"] },
        ],
        nonGoals: ["Publish or write to the source project"],
        missing: [],
        conflicts: [],
      },
    };
  },
};

export const implementer = {
  async generate(request) {
    const { observations } = JSON.parse(request.messages[0].content);
    const read = observations.find((entry) => entry.type === "read" && entry.path === "app.txt");
    if (!read) return { kind: "structured", value: { type: "read", path: "app.txt" } };
    if (observations.some((entry) => entry.type === "write" && entry.path === "app.txt")) {
      return { kind: "structured", value: { type: "done" } };
    }
    return {
      kind: "structured",
      value: {
        type: "write",
        path: "app.txt",
        expectedIdentity: read.identity,
        content: expectedContent,
      },
    };
  },
};

export function checker({ evidence }) {
  const view = workflowEvidenceView(evidence);
  const candidate = view.candidate("app.txt");
  const check = view.check("verify");
  let verdict = "insufficient";
  if (candidate && check && candidate.candidateIdentity === check.candidateIdentity) {
    if (check.result.status === "failed") verdict = "unmet";
    if (check.result.status === "passed") {
      verdict =
        candidate.content === expectedContent && check.result.stdout === expectedContent
          ? "met"
          : "unmet";
    }
  }
  return {
    verdicts: [
      {
        schema: "lorelum.judge.verdict/v1",
        criterionId: "content",
        verdict,
        evidenceIds: [candidate, check].filter(Boolean).map((item) => item.evidenceId),
      },
    ],
  };
}

export function contentVerification(command) {
  const evidenceIds = [workflowCandidateEvidenceId("app.txt"), workflowCheckEvidenceId("verify")];
  const definition = {
    schema: "lorelum.judge.measurement-definition/v2",
    id: "execution-check",
    criteria: [
      {
        schema: "lorelum.judge.criterion/v1",
        id: "content",
        kind: "contract",
        description: "Candidate and independently executed check contain expected content",
        mandatory: true,
        source: { origin: "contract", ref: "content" },
        anchors: [
          { verdict: "met", description: "Both match" },
          { verdict: "unmet", description: "Either differs" },
        ],
        evidence: evidenceIds.map((evidenceId) => ({ evidenceId, role: "primary" })),
      },
    ],
    metadata: [{ criterionId: "content", role: "decisive", covers: [], appliesTo: ["code"] }],
  };
  const input = {
    definition,
    method: { kind: "program", checker: { id: "content-checker", version: "3" } },
  };
  const prepared = prepareReview(
    { ...input, evidence: evidenceIds.map((id) => ({ id, status: "unavailable" })) },
    { checker },
  );
  assert(prepared.ok, "content review must prepare successfully");
  return {
    checks: [
      {
        id: "verify",
        version: null,
        environmentIdentity: null,
        ...command,
        readPaths: ["."],
        timeoutMs: 30000,
        maxOutputBytes: 4096,
      },
    ],
    review: {
      input,
      ports: { checker },
      gate: {
        id: "execution-gate",
        taskClass: "code",
        evidenceShape: "code",
        policy: policyFor(prepared.value.definition, prepared.value.instrument),
      },
    },
  };
}

export function contentEditPermission(revision, workspace, command, verification) {
  return {
    planIdentity: revision.identity,
    planRevision: revision.revision,
    workspaceIdentity: workspace.identity,
    readPaths: ["app.txt"],
    commandReadPaths: ["."],
    writePaths: ["app.txt"],
    writablePaths: [],
    commands: [command],
    disclosures: ["plan", "file-content", "command-output", "review"],
    modelRecipient: "offline-implementer",
    limits: {
      totalTimeMs: 120000,
      commandTimeMs: 30000,
      modelCalls: 8,
      actions: 8,
      commands: 2,
      outputBytes: 65536,
    },
    expiresAt: Date.now() + 180000,
    isolation: "bubblewrap-no-network",
    verificationIdentity: verificationIdentity(verification),
  };
}
