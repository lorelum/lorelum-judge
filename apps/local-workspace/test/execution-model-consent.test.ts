import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowSessionEvent } from "@lorelum/judge-protocol";
import type { ModelRequest } from "@lorelum/judge-runtime";
import { createOfflineModel } from "../src/model.js";
import { SessionRouter } from "../src/session.js";

type State = {
  workspace: { identity: string };
  model: { recipient: string };
  planningSessionIdentity: string | null;
  plan: { identity: string; revision: number };
  disclosure: { identity: string };
  executionDisclosure: {
    identity: string;
    request: { config: unknown; messages: unknown };
  } | null;
  execution: {
    status: string;
    proposal: { identity: string };
    result: { reason: string; evidence: { reviewStatus: string }; usage: { modelCalls: number } };
    actions: { event: WorkflowSessionEvent }[];
  };
};

const linux = process.platform === "linux" ? describe : describe.skip;
// Real bubblewrap startup validates the runner's toolchain before the command executes.
const sandboxTimeoutMs = 90_000;
const executionTimeoutMs = 180_000;
linux("configured execution model consent", () => {
  test.each([
    "deny",
    "cancel",
    "cancel after check",
    "cancel on second review attempt",
    "cancel after review",
    "provider failure",
  ] as const)(
    "%s during a repeated independent review",
    async (outcome) => {
      const root = await mkdtemp(join(tmpdir(), "execution-model-consent-"));
      const offline = createOfflineModel({
        targetPath: "note.txt",
        replacement: "fixture",
        checkDescription: "Check the note",
      });
      const sent: { messages: ModelRequest["messages"]; model: string; temperature: number }[] = [];
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body = (await req.json()) as (typeof sent)[number];
          sent.push(body);
          let content: string;
          if (sent.length === 1) {
            const plan = await offline.generate({
              messages: body.messages,
              runId: "plan",
              stepIndex: 0,
              signal: req.signal,
              tools: [],
            });
            if (plan.kind !== "structured") throw new Error("Expected an offline plan");
            content = JSON.stringify(plan.value);
          } else if (sent.length === 2) content = JSON.stringify({ type: "done" });
          else return new Response("synthetic failure", { status: 503 });
          return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
        },
      });
      const config = { model: "fixture-model", temperature: 0 };
      const session = new SessionRouter({
        configuredModel: { endpoint: new URL("/v1", provider.url).href, config },
      });
      const call = async (action: string, payload: unknown = {}) => {
        const response = (await session.dispatch(action, payload)) as {
          ok: boolean;
          state: State;
          error?: { message: string };
        };
        if (!response.ok) throw new Error(`${action}: ${response.error?.message}`);
        return response.state;
      };
      try {
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: root, stdio: "ignore" });
        git("init");
        await writeFile(join(root, "note.txt"), "fixture");
        git("add", "note.txt");
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-m",
          "base",
        );
        const { workspace } = await call("workspace.discover", { root, exclusions: [] });
        const { model } = await call("model.configured");
        const task = {
          schema: "lorelum.judge.task-contract/v1",
          id: "task",
          taskClass: "code",
          text: "Check the note",
        };
        const source = {
          id: "request",
          kind: "user",
          locator: "user",
          version: "1",
          content: task.text,
          status: "available",
        };
        const { planningSessionIdentity } = await call("planning.create", {
          id: "plan",
          inputs: { task, sources: [source] },
        });
        const { disclosure } = await call("planning.preview", {
          identity: planningSessionIdentity,
        });
        const approval = { identity: disclosure.identity, requestId: crypto.randomUUID() };
        await call("planning.authorize", approval);
        const { plan } = await call("planning.generate", approval);
        await call("planning.confirm", { identity: plan.identity, revision: plan.revision });
        const command = { executable: "/usr/bin/true", cwd: ".", args: [] };
        const proposed = await call("execution.propose", {
          permission: {
            planIdentity: plan.identity,
            planRevision: plan.revision,
            workspaceIdentity: workspace.identity,
            readPaths: [],
            writePaths: [],
            commandReadPaths: ["."],
            writablePaths: [],
            commands: [command],
            disclosures: ["plan", "command-output", "review"],
            modelRecipient: model.recipient,
            limits: {
              totalTimeMs: executionTimeoutMs,
              commandTimeMs: sandboxTimeoutMs,
              modelCalls: 3,
              actions: 2,
              commands: 1,
              outputBytes: 10000,
            },
            expiresAt: Date.now() + executionTimeoutMs,
            isolation: "bubblewrap-no-network",
          },
          verification: {
            checks: [
              {
                ...command,
                id: "check",
                version: "1",
                environmentIdentity: null,
                readPaths: ["."],
                timeoutMs: sandboxTimeoutMs,
                maxOutputBytes: 1000,
              },
            ],
            review: { input: { repetitions: 2 } },
          },
        });
        const { identity } = proposed.execution.proposal;
        await call("execution.authorize", { identity, decisionRef: "test:consent" });
        const events: WorkflowSessionEvent[] = [];
        const previews: NonNullable<State["executionDisclosure"]>[] = [];
        const decisions: Promise<unknown>[] = [];
        const finishAttempts = outcome === "provider failure" || outcome === "cancel after review";
        const approvedAttempts = finishAttempts
          ? 3
          : outcome === "cancel on second review attempt"
            ? 2
            : 1;
        session.subscribe((raw) => {
          const event = raw as WorkflowSessionEvent;
          events.push(event);
          if (
            (outcome === "cancel after check" &&
              event.actionKind === "check" &&
              event.status === "passed") ||
            (outcome === "cancel after review" &&
              event.actionKind === "review" &&
              event.status === "failed")
          )
            decisions.push(call("execution.cancel", { identity }));
          if (event.actionKind !== "model" || event.stage !== "proposed") return;
          const preview = (session.snapshot() as State).executionDisclosure;
          if (!preview) return;
          previews.push(preview);
          if (previews.length <= approvedAttempts)
            decisions.push(call("execution.disclosure.allow", { identity: preview.identity }));
          else if (outcome === "deny")
            decisions.push(call("execution.disclosure.deny", { identity: preview.identity }));
          else decisions.push(call("execution.cancel", { identity }));
        });
        const state = await call("execution.run", { identity });
        await Promise.all(decisions);
        const failed = outcome === "provider failure";
        expect(state.execution.status).toBe(failed ? "failed" : "cancelled");
        expect(state.executionDisclosure).toBeNull();
        expect(state.execution.result.usage.modelCalls).toBe(approvedAttempts);
        expect(sent).toHaveLength(1 + approvedAttempts);
        const stoppedAtDisclosure = !finishAttempts && outcome !== "cancel after check";
        expect(previews).toHaveLength(approvedAttempts + Number(stoppedAtDisclosure));
        const modelEvents = events.filter(({ actionKind }) => actionKind === "model");
        expect([...new Set(modelEvents.map(({ actionId }) => actionId))]).toEqual(
          previews.map(({ identity }) => identity),
        );
        for (const [index, preview] of previews.entries()) {
          const statuses = modelEvents
            .filter(({ actionId }) => actionId === preview.identity)
            .map(({ status }) => status);
          expect(preview.request.config).toEqual(config);
          if (index < approvedAttempts) {
            expect(statuses).toEqual([
              "proposed",
              "allowed",
              "started",
              index === 0 ? "completed" : "failed",
            ]);
            expect(sent[index + 1]).toMatchObject({
              ...config,
              messages: preview.request.messages,
            });
          } else {
            expect(statuses).toEqual(
              outcome === "deny" ? ["proposed", "denied", "cancelled"] : ["proposed", "cancelled"],
            );
          }
        }
        const check = state.execution.actions.find(({ event }) => event.actionKind === "check");
        expect(check?.event.status).toBe("passed");
        expect(state.execution.result.evidence.reviewStatus).toBe(
          finishAttempts
            ? "failed"
            : outcome === "cancel after check"
              ? "unavailable"
              : "cancelled",
        );
        if (outcome === "deny") expect(state.execution.result.reason).toBe("authorization_denied");
      } finally {
        await session.close();
        provider.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
