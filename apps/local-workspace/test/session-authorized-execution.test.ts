import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRouter } from "../src/session.js";
import { type ActionPayloads, decodeWorkspaceCommand } from "../src/workspace-actions.js";
import type { WorkspaceState } from "../src/workspace-contract.js";
import {
  approvalFor,
  call,
  createPlan,
  offline,
  planRef,
  required,
  sources,
  success,
  task,
} from "./session-fixtures.js";

function offlineProposal(plan: ActionPayloads["planning.confirm"], workspaceIdentity: string) {
  const command = { executable: "/usr/bin/true", args: [], cwd: "." };
  return {
    permission: {
      planIdentity: plan.identity,
      planRevision: plan.revision,
      workspaceIdentity,
      readPaths: [offline.targetPath],
      commandReadPaths: ["."],
      writePaths: [offline.targetPath],
      writablePaths: [],
      commands: [command],
      disclosures: ["plan", "file-content", "command-output", "review"],
      modelRecipient: "offline (local deterministic model)",
      limits: {
        totalTimeMs: 180000,
        commandTimeMs: 90000,
        modelCalls: 4,
        actions: 4,
        commands: 1,
        outputBytes: 10000,
      },
      expiresAt: Date.now() + 180000,
      isolation: "bubblewrap-no-network",
    },
    verification: {
      checks: [
        {
          id: "check",
          version: "1",
          environmentIdentity: null,
          ...command,
          readPaths: ["."],
          timeoutMs: 90000,
          maxOutputBytes: 1000,
        },
      ],
    },
  } satisfies ActionPayloads["execution.propose"];
}

test("execution proposal decoder rejects malformed permission and verification fields", () => {
  const plan = { identity: `sha256:${"a".repeat(64)}`, revision: 1 } as const;
  const input = offlineProposal(plan, "workspace");
  const { permission, verification } = input;
  const decode = (patch: object) =>
    decodeWorkspaceCommand("execution.propose", { ...input, ...patch });
  expect(decode({})?.action).toBe("execution.propose");
  for (const patch of [
    { permission: { ...permission, extra: true } },
    { permission: { ...permission, limits: { ...permission.limits, extra: 1 } } },
    { permission: { ...permission, commands: [{ ...permission.commands[0], extra: true }] } },
    { verification: { ...verification, extra: true } },
    { verification: { checks: [{ ...verification.checks[0], extra: true }] } },
    { verification: { ...verification, review: { input: { repetitions: 0 } } } },
    { verification: { ...verification, review: { input: { timeoutMs: -1 } } } },
  ])
    expect(decode(patch), JSON.stringify(patch)).toBeNull();
});

const linux = process.platform === "linux" ? describe : describe.skip;
linux("real workspace authorization", () => {
  test("withdrawing a bound plan revokes an unused execution approval without losing its source", async () => {
    const session = new SessionRouter();
    const root = await mkdtemp(join(tmpdir(), "withdraw-bound-plan-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      await writeFile(join(root, offline.targetPath), "base");
      git("add", offline.targetPath);
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      const discovered = await call(session, "workspace.discover", { root, exclusions: [] });
      const workspaceIdentity = discovered.state.workspace!.identity;
      const { plan } = await createPlan(session, workspaceIdentity);
      const draft = planRef(plan!);
      expect((await call(session, "planning.confirm", draft)).ok).toBe(true);
      const input = offlineProposal(plan!, workspaceIdentity);
      const proposed = await call(session, "execution.propose", input);
      expect(proposed.ok).toBe(true);
      const { identity: old } = proposed.state.execution.proposal!;
      expect(
        (await call(session, "execution.authorize", { identity: old, decisionRef: "original" })).ok,
      ).toBe(true);

      const withdrawn = await call(session, "planning.reject", draft);
      expect(withdrawn).toMatchObject({
        ok: true,
        state: {
          workspace: { identity: workspaceIdentity },
          plan: { status: "revoked", eligible: false },
          execution: { status: "idle", proposal: null },
        },
      });
      expect((await call(session, "execution.run", { identity: old })).ok).toBe(false);
      expect((await call(session, "execution.propose", input)).ok).toBe(false);
      expect((await call(session, "planning.confirm", draft)).ok).toBe(false);

      // The unused session retains its pinned reader; a different plan cannot claim it.
      const newPlan = {
        id: "other-plan",
        inputs: { task, sources },
        paths: [offline.targetPath],
        workspaceIdentity,
      };
      const before = session.snapshot();
      expect(await call(session, "planning.create", newPlan)).toMatchObject({
        ok: false,
        error: {
          message: "Rediscover the workspace before selecting project paths for a different plan",
        },
        state: before,
      });
      const rediscovered = success(
        await call(session, "workspace.discover", { root, exclusions: [] }),
      );
      const rebinding = success(
        await call(session, "planning.create", {
          ...newPlan,
          workspaceIdentity: required(rediscovered.workspace, "rediscovered workspace").identity,
        }),
      );
      expect(rebinding.planningSessionIdentity).not.toBe(before.planningSessionIdentity);
      const previewB = success(
        await call(session, "planning.preview", {
          identity: required(rebinding.planningSessionIdentity, "new plan session"),
        }),
      );
      expect(previewB.disclosure?.request.sources).toContainEqual(
        expect.objectContaining({
          locator: "selected-workspace",
          version: rediscovered.workspace?.identity,
        }),
      );
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("only one replacement can claim a live receipt, and it cannot inherit the old approval", async () => {
    const session = new SessionRouter();
    const root = await mkdtemp(join(tmpdir(), "replace-permission-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      await writeFile(join(root, offline.targetPath), "original");
      git("add", offline.targetPath);
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      const workspace = required(
        success(await call(session, "workspace.discover", { root, exclusions: [] })).workspace,
        "workspace",
      );
      const plan = required((await createPlan(session, workspace.identity)).plan, "plan");
      success(await call(session, "planning.confirm", planRef(plan)));
      const input = offlineProposal(plan, workspace.identity);
      const a = required(
        success(await call(session, "execution.propose", input)).execution.proposal,
        "original proposal",
      ).identity;
      success(await call(session, "execution.authorize", { identity: a, decisionRef: "original" }));
      const replacement = {
        ...input,
        replaces: a,
        permission: { ...input.permission, limits: { ...input.permission.limits, actions: 3 } },
      };
      const [winner, stale] = await Promise.all([
        call(session, "execution.propose", replacement),
        call(session, "execution.propose", replacement),
      ]);
      const proposed = success(winner);
      const b = required(proposed.execution.proposal, "replacement proposal").identity;
      expect(b).not.toBe(a);
      expect(proposed.execution.status).toBe("proposed");
      expect(stale).toMatchObject({ ok: false, state: proposed });
      for (const attempt of [
        await call(session, "execution.propose", input),
        await call(session, "execution.authorize", { identity: a, decisionRef: "stale tab" }),
        await call(session, "execution.run", { identity: b }),
      ])
        expect(attempt).toMatchObject({ ok: false, state: proposed });

      const authorized = success(
        await call(session, "execution.authorize", { identity: b, decisionRef: "fresh" }),
      );
      for (const action of ["execution.run", "execution.cancel"] as const) {
        expect(await call(session, action, { identity: a })).toMatchObject({
          ok: false,
          error: { message: "Permission identity mismatch" },
          state: authorized,
        });
        expect(await session.dispatch(action, {})).toMatchObject({
          ok: false,
          error: { code: "invalid_command" },
          state: authorized,
        });
      }
      // The UI explicitly cancels the displayed receipt as soon as its draft changes.
      const edited = success(await call(session, "execution.cancel", { identity: b }));
      expect(edited.execution.status).toBe("cancelled");
      expect(await call(session, "execution.cancel", { identity: b })).toMatchObject({
        ok: false,
        state: edited,
      });
      expect(await call(session, "execution.propose", { ...input, replaces: b })).toMatchObject({
        ok: false,
        state: edited,
      });
      expect(await call(session, "execution.run", { identity: b })).toMatchObject({
        ok: false,
        state: edited,
      });
      expect(success(await call(session, "execution.propose", input)).execution.status).toBe(
        "proposed",
      );
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("configured execution requires a fresh decision for each provider request", async () => {
    let providerCalls = 0;
    let planningMessages: unknown;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        providerCalls++;
        const body = await request.json();
        if (body.messages.length === 2 && body.messages[0].role === "system") {
          planningMessages = body.messages;
          const input = JSON.parse(body.messages[1].content);
          const acceptance = [
            {
              id: "replace",
              text: "Update the note",
              source: { origin: "user", ref: "request" },
            },
          ];
          const plan = {
            schema: "workflow-plan/v1",
            id: input.id,
            revision: input.revision,
            task: { ...input.task, acceptance },
            sources: input.sources,
            goal: "Update the note",
            scope: ["note.txt"],
            steps: [{ id: "replace", description: "Update the note", acceptanceIds: ["replace"] }],
            checks: [{ id: "check", description: "Run the check", acceptanceIds: ["replace"] }],
            nonGoals: ["Publish changes"],
            missing: [],
            conflicts: [],
          };
          return Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
        }
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ type: "read", path: "note.txt" }) } }],
        });
      },
    });
    try {
      for (const decision of ["deny", "cancel", "expire", "allow"] as const) {
        const root = await mkdtemp(join(tmpdir(), "execution-disclosure-"));
        const session = new SessionRouter();
        try {
          const git = (...args: string[]) =>
            execFileSync("git", args, { cwd: root, stdio: "ignore" });
          git("init");
          git("config", "user.email", "test@example.invalid");
          git("config", "user.name", "Test");
          await writeFile(join(root, "note.txt"), "base");
          git("add", "note.txt");
          git("commit", "-m", "base");
          expect((await call(session, "workspace.discover", { root, exclusions: [] })).ok).toBe(
            true,
          );
          const workspace = required(session.snapshot().workspace, "discovered workspace");
          const endpoint = `http://127.0.0.1:${server.port}/v1`;
          const configured = await call(session, "model.configure", {
            endpoint,
            model: "local-model",
            apiKey: "execution-secret",
          });
          expect(configured.ok).toBe(true);
          const created = await call(session, "planning.create", {
            id: "plan",
            inputs: { task, sources },
          });
          const preview = await call(session, "planning.preview", {
            identity: required(created.state.planningSessionIdentity, "planning session identity"),
          });
          const approval = approvalFor(preview.state.disclosure!.identity);
          await call(session, "planning.authorize", approval);
          const generated = await call(session, "planning.generate", approval);
          expect(generated.ok).toBe(true);
          expect(planningMessages).toEqual(preview.state.disclosure!.request.messages);
          await call(session, "planning.confirm", {
            identity: generated.state.plan!.identity,
            revision: generated.state.plan!.revision,
          });
          const command = { executable: "/usr/bin/true", args: [], cwd: "." };
          const input = {
            permission: {
              planIdentity: generated.state.plan!.identity,
              planRevision: generated.state.plan!.revision,
              workspaceIdentity: workspace.identity,
              readPaths: ["note.txt"],
              commandReadPaths: ["."],
              writePaths: ["note.txt"],
              writablePaths: [],
              commands: [command],
              disclosures: ["plan", "file-content", "command-output", "review"],
              modelRecipient: configured.state.model!.recipient,
              limits: {
                totalTimeMs: 30000,
                commandTimeMs: 15000,
                modelCalls: 4,
                actions: 4,
                commands: 1,
                outputBytes: 10000,
              },
              expiresAt: Date.now() + (decision === "expire" ? 1000 : 30000),
              isolation: "bubblewrap-no-network",
            },
            verification: {
              checks: [
                {
                  id: "check",
                  version: "1",
                  environmentIdentity: null,
                  ...command,
                  readPaths: ["."],
                  timeoutMs: 15000,
                  maxOutputBytes: 1000,
                },
              ],
            },
          } satisfies ActionPayloads["execution.propose"];
          const proposed = await call(session, "execution.propose", input);
          expect(proposed.ok).toBe(true);
          const proposal = proposed.state.execution.proposal!;
          expect(
            (
              await call(session, "execution.authorize", {
                identity: proposal.identity,
                decisionRef: "user-approved",
              })
            ).ok,
          ).toBe(true);
          const baseline = providerCalls;
          if (decision === "allow") {
            const authorized = session.snapshot();
            const permission = input.permission;
            const check = input.verification.checks[0]!;
            const replace = (patch: object) =>
              session.dispatch("execution.propose", {
                ...input,
                replaces: proposal.identity,
                ...patch,
              });
            expect(await replace({ permission: { ...permission, extra: true } })).toMatchObject({
              ok: false,
              error: { code: "invalid_command" },
              state: authorized,
            });
            for (const invalid of [
              { permission: { ...permission, modelRecipient: "other recipient" } },
              { permission: { ...permission, workspaceIdentity: "other workspace" } },
              { permission: { ...permission, planRevision: permission.planRevision + 1 } },
              { permission: { ...permission, verificationIdentity: permission.planIdentity } },
              { permission: { ...permission, limits: { ...permission.limits, modelCalls: 0 } } },
              { verification: { checks: [{ ...check, id: "not-in-plan" }] } },
              {
                verification: {
                  checks: [{ ...check, timeoutMs: permission.limits.commandTimeMs + 1 }],
                },
              },
            ])
              expect(await replace(invalid)).toMatchObject({ ok: false, state: authorized });
            expect(providerCalls).toBe(baseline);
          }
          const seen: string[] = [];
          const observations: {
            recipient: string;
            messages: readonly unknown[];
            model: string;
            calls: number;
            raw: string;
          }[] = [];
          const unsubscribe = session.subscribe((event) => {
            if (event.stage !== "proposed") return;
            const disclosure = session.snapshot().executionDisclosure;

            if (!disclosure) return;
            observations.push({
              recipient: disclosure.recipient,
              messages: disclosure.request.messages,
              model: disclosure.request.config.model,
              calls: providerCalls,
              raw: JSON.stringify(disclosure),
            });
            seen.push(disclosure.identity);
            if (decision === "cancel")
              void call(session, "execution.cancel", { identity: proposal.identity });
            else if (decision === "deny" || (decision === "allow" && seen.length > 1))
              void call(session, "execution.disclosure.deny", { identity: disclosure.identity });
            else if (decision === "allow")
              void call(session, "execution.disclosure.allow", { identity: disclosure.identity });
          });
          const run = await call(session, "execution.run", { identity: proposal.identity });
          if (decision === "expire") {
            expect(run.state.execution).toMatchObject({
              result: { workspaceRoot: null },
              diffAvailable: true,
            });
            expect(
              await call(session, "report.reveal", {
                identity: run.state.execution.result!.identity,
                allowFullCandidateDiff: true,
              }),
            ).toMatchObject({
              ok: true,
              state: { execution: { result: { report: { diff: expect.any(String) } } } },
            });
          }
          unsubscribe();
          expect(seen.length).toBeGreaterThan(0);
          if (decision === "allow") expect(seen).toHaveLength(2);
          for (const [index, observed] of observations.entries()) {
            expect(observed.recipient).toContain("127.0.0.1");
            expect(observed.messages.length).toBeGreaterThan(0);
            expect(observed.model).toBe("local-model");
            expect(observed.raw).not.toContain("execution-secret");
            expect(observed.calls).toBe(baseline + (decision === "allow" ? index : 0));
          }
          expect(providerCalls - baseline).toBe(decision === "allow" ? 1 : 0);
          expect(
            (
              await call(session, "execution.disclosure.allow", {
                identity: required(seen[0], "previous execution disclosure"),
              })
            ).ok,
          ).toBe(false);
        } finally {
          await session.close();
          await rm(root, { recursive: true, force: true });
        }
      }
    } finally {
      server.stop(true);
    }
  }, 60000);

  test("discovers dirty/untracked files, excludes before review, and revokes a separate execution decision", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-session-"));
    const session = new SessionRouter();
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(root, "note.txt"), "base");
      git("add", "note.txt");
      git("commit", "-m", "base");
      await writeFile(join(root, "note.txt"), "dirty");
      await writeFile(join(root, "secret.txt"), "private");
      const discovery = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: "secret.txt", reason: "private" }],
      });
      expect(discovery.ok).toBe(true);
      const workspace = required(discovery.state.workspace, "discovered workspace");

      expect(workspace.candidates.find((item) => item.path === "note.txt")?.origin).toBe(
        "modified",
      );
      expect(workspace.candidates.find((item) => item.path === "secret.txt")?.status).toBe(
        "excluded",
      );
      const plan = await createPlan(session);
      success(await call(session, "planning.confirm", planRef(plan.plan!)));
      const proposalInput = offlineProposal(plan.plan!, workspace.identity);
      const invalidProposal = await call(session, "execution.propose", {
        ...proposalInput,
        permission: { ...proposalInput.permission, planRevision: plan.plan!.revision + 1 },
      });
      expect(invalidProposal.ok).toBe(false);
      expect(invalidProposal.state.execution.proposal).toBeNull();
      const proposal = await call(session, "execution.propose", proposalInput);
      expect(proposal.ok).toBe(true);
      const proposed = proposal.state.execution.proposal!;
      success(
        await call(session, "execution.authorize", {
          identity: proposed.identity,
          decisionRef: "user-approved",
        }),
      );
      const reconfigured = await call(session, "model.configure", {
        endpoint: "http://127.0.0.1:1234/v1",
        model: "new-model",
        apiKey: "execution-replacement-key",
      });
      expect(reconfigured).toMatchObject({
        ok: true,
        state: {
          workspace: null,
          execution: { status: "idle", proposal: null },
          plan: { eligible: false },
        },
      });
      expect((await call(session, "execution.run", { identity: proposed.identity })).ok).toBe(
        false,
      );
      const rediscovered = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: "secret.txt", reason: "private" }],
      });
      const restoredWorkspace = required(success(rediscovered).workspace, "rediscovered workspace");
      const restored = required(
        (await createPlan(session, restoredWorkspace.identity)).plan,
        "plan",
      );
      success(await call(session, "planning.confirm", planRef(restored)));
      const restoredInput = offlineProposal(restored, restoredWorkspace.identity);
      const restoredProposal = success(await call(session, "execution.propose", restoredInput));
      const original = required(restoredProposal.execution.proposal, "proposal").identity;
      success(
        await call(session, "execution.authorize", { identity: original, decisionRef: "restored" }),
      );
      const revision = await call(session, "planning.preview", {
        ...planRef(restored),
        instructions: "Keep the edit limited to the note",
      });
      expect(revision.ok).toBe(true);
      const grant = approvalFor(revision.state.disclosure!.identity);
      expect((await call(session, "planning.authorize", grant)).ok).toBe(true);
      const revised = await call(session, "planning.generate", grant);
      expect(revised).toMatchObject({
        ok: true,
        state: {
          workspace: { identity: restoredWorkspace.identity },
          plan: { revision: restored.revision + 1, status: "draft", eligible: false },
          execution: { status: "idle", proposal: null },
        },
      });
      expect((await call(session, "execution.run", { identity: original })).ok).toBe(false);
      const draft = required(revised.state.plan, "revised draft");
      const revisedInput = offlineProposal(draft, restoredWorkspace.identity);
      expect((await call(session, "execution.propose", revisedInput)).ok).toBe(false);
      success(await call(session, "planning.confirm", planRef(draft)));
      expect((await call(session, "execution.propose", restoredInput)).ok).toBe(false);
      const reproposed = success(await call(session, "execution.propose", revisedInput));
      const fresh = required(reproposed.execution.proposal, "revised proposal").identity;
      expect((await call(session, "execution.run", { identity: fresh })).ok).toBe(false);
      success(
        await call(session, "execution.authorize", { identity: fresh, decisionRef: "revised" }),
      );

      let terminalSnapshot: WorkspaceState | undefined;

      session.subscribe((event) => {
        if (event.stage === "terminal") terminalSnapshot = session.snapshot();
      });

      const completed = await call(session, "execution.run", { identity: fresh });
      const final = success(completed);
      const finalResult = required(final.execution.result, "completed result");
      expect(final.execution.status).toBe("completed");
      expect(
        finalResult.report?.checks,
        JSON.stringify({
          evidence: finalResult.evidence,
          usage: finalResult.usage,
        }),
      ).toBe("complete");
      expect(terminalSnapshot?.sequence).toBe(final.sequence);
      expect(terminalSnapshot?.execution.result?.report?.checks).toBe("complete");
      expect(terminalSnapshot?.execution.status).toBe("completed");
      expect(finalResult.evidence).toMatchObject({
        checks: [{ spec: { id: "check" }, result: { status: "passed", exitCode: 0 } }],
      });
      const candidate = finalResult.workspaceRoot;
      if (!candidate) throw new Error("Completed execution did not return its private copy");
      expect(await readFile(join(candidate, "note.txt"), "utf8")).toBe(offline.replacement);
      const approvalA = { identity: finalResult.identity, allowFullCandidateDiff: true } as const;
      expect(approvalA.identity).toEqual(expect.any(String));
      expect(await call(session, "report.reveal", approvalA)).toMatchObject({
        ok: true,
        state: {
          execution: {
            diffRevealed: true,
            result: {
              identity: approvalA.identity,
              report: { diff: expect.stringContaining(offline.replacement) },
            },
          },
        },
      });
      const refreshed = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: "secret.txt", reason: "private" }],
      });
      expect(refreshed.ok).toBe(true);
      expect(refreshed.state.execution).toMatchObject({
        result: null,
        diffAvailable: false,
        diffRevealed: false,
        previousResults: expect.arrayContaining([
          expect.objectContaining({
            identity: approvalA.identity,
            workspaceRoot: null,
            report: expect.objectContaining({ diff: expect.stringContaining(offline.replacement) }),
          }),
        ]),
      });
      expect(await call(session, "report.reveal", approvalA)).toMatchObject({
        ok: false,
        state: { sequence: refreshed.state.sequence, execution: { result: null } },
      });
      expect(existsSync(candidate)).toBe(false);
      expect(await readFile(join(root, "note.txt"), "utf8")).toBe("dirty");
      const refreshedWorkspace = required(refreshed.state.workspace, "refreshed workspace");

      const refreshedPlan = required((await createPlan(session)).plan, "refreshed plan");
      success(await call(session, "planning.confirm", planRef(refreshedPlan)));
      const stoppedProposal = success(
        await call(
          session,
          "execution.propose",
          offlineProposal(refreshedPlan, refreshedWorkspace.identity),
        ),
      );
      const stopIdentity = required(stoppedProposal.execution.proposal, "proposal to cancel");
      success(
        await call(session, "execution.authorize", {
          identity: stopIdentity.identity,
          decisionRef: "stop-after-check",
        }),
      );
      const unsubscribe = session.subscribe((event) => {
        if (event.stage === "check" && event.status === "passed")
          void call(session, "execution.cancel", { identity: stopIdentity.identity });
      });
      const stopped = (await call(session, "execution.run", { identity: stopIdentity.identity }))
        .state;
      const stoppedResult = required(stopped.execution.result, "cancelled result");
      unsubscribe();
      expect(stopped.execution.status).toBe("cancelled");
      expect(stoppedResult.report?.checks).toBe("complete");
      const identityB = stoppedResult.identity;
      expect(identityB).not.toBe(approvalA.identity);
      for (const rejected of [
        approvalA,
        { allowFullCandidateDiff: true },
        { identity: identityB },
        { identity: identityB, allowFullCandidateDiff: false },
      ]) {
        expect((await session.dispatch("report.reveal", rejected)).ok).toBe(false);
        expect(session.snapshot()).toMatchObject({
          sequence: stopped.sequence,
          execution: {
            diffAvailable: true,
            diffRevealed: false,
            result: { identity: identityB, report: { diff: null } },
          },
        });
      }
      expect(
        await call(session, "report.reveal", { identity: identityB, allowFullCandidateDiff: true }),
      ).toMatchObject({
        ok: true,
        state: {
          execution: {
            diffRevealed: true,
            result: {
              identity: identityB,
              report: { diff: expect.stringContaining(offline.replacement) },
            },
          },
        },
      });
      await session.close();
      for (const candidate of [finalResult.workspaceRoot, stoppedResult.workspaceRoot])
        if (candidate) expect(await Bun.file(join(candidate, "note.txt")).exists()).toBe(false);
      expect(await readFile(join(root, "note.txt"), "utf8")).toBe("dirty");
      expect(await readFile(join(root, "secret.txt"), "utf8")).toBe("private");
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 240000);

  test("rediscovery during a check keeps the stopped run in history, not in the new workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "replace-running-workspace-"));
    const session = new SessionRouter();
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      await writeFile(join(root, offline.targetPath), "base");
      await writeFile(join(root, "other.txt"), "other");
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      const discovered = success(
        await call(session, "workspace.discover", { root, exclusions: [] }),
      );
      const original = required(discovered.workspace, "original workspace").identity;
      const plan = required((await createPlan(session, original)).plan, "plan");
      success(await call(session, "planning.confirm", planRef(plan)));
      const proposed = success(
        await call(session, "execution.propose", offlineProposal(plan, original)),
      );
      const { identity } = required(proposed.execution.proposal, "proposal");
      success(await call(session, "execution.authorize", { identity, decisionRef: "start" }));

      let replacement: Promise<WorkspaceState> | undefined;
      const unsubscribe = session.subscribe((event) => {
        if (event.stage !== "check" || event.status !== "passed") return;
        unsubscribe();
        replacement = call(session, "workspace.discover", {
          root,
          exclusions: [{ path: "other.txt", reason: "replacement scope" }],
        }).then(success);
      });
      success(await call(session, "execution.run", { identity }));
      await required(replacement, "rediscovery at the completed check");

      const state = session.snapshot();
      const next = required(state.workspace, "replacement workspace").identity;
      expect(next).not.toBe(original);
      expect(state.execution).toMatchObject({
        status: "idle",
        result: null,
        proposal: null,
        diffAvailable: false,
        previousResults: [
          {
            status: "cancelled",
            workspaceRoot: null,
            report: { checks: "complete", diff: null },
          },
        ],
      });
      const archived = required(state.execution.previousResults[0], "archived run");
      expect(
        (
          await call(session, "report.reveal", {
            identity: archived.identity,
            allowFullCandidateDiff: true,
          })
        ).ok,
      ).toBe(false);
      const fresh = required((await createPlan(session, next)).plan, "replacement plan");
      success(await call(session, "planning.confirm", planRef(fresh)));
      const reproposed = success(
        await call(session, "execution.propose", offlineProposal(fresh, next)),
      );
      expect(reproposed.execution.proposal?.permission.workspaceIdentity).toBe(next);
      expect(await readFile(join(root, offline.targetPath), "utf8")).toBe("base");
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 240000);
});
