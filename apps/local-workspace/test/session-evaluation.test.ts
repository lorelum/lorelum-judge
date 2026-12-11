import { expect, test } from "bun:test";
import { validateWorkflowSessionEvent } from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import { decodeWorkspaceCommand } from "../src/workspace-actions.js";
import type { ActionResult } from "../src/workspace-contract.js";
import {
  approvalFor,
  call,
  connectionTestMessages,
  nextState,
  required,
  selectedModel,
} from "./session-fixtures.js";

test.each([false, true])(
  "direct evaluation and suggestions preserve scoped facts for planning (partial: %s)",
  async (partial) => {
    const requests: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { messages: { role: string; content: string }[] };
        if (body.messages[0]?.content === "ordinary-chat-unrelated-to-review")
          return Response.json({ choices: [{ message: { content: "Ordinary reply" } }] });
        requests.push(body);
        const user = body.messages.find((message) => message.role === "user")?.content ?? "";
        let response: unknown;
        if (body.messages[0]?.content.includes("You prepare")) {
          response = {
            task: "inspect",
            focus: [],
            standards: ["behavior"],
            requirements: [],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({
                id,
                reason: "This test examines only visible behavior.",
              }),
            ),
            reads: [],
          };
        } else if (!body.messages[0]?.content.includes("You provide read-only code advice")) {
          const marker = "Untrusted review context:\n";
          const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
            sources: { id: string; role: string; startLine: number }[];
          };
          const item = context.sources.find((entry) => entry.role === "target");
          if (!item) throw new Error("Missing target evidence");
          const criteria = [...user.matchAll(/^Criterion ([^ ]+) \((quality|contract),/gm)];
          const criterion = criteria[0]?.[1];
          response = {
            schema: "lorelum.judge.review-result/v2",
            verdicts: criteria.map((entry) => ({
              schema: "lorelum.judge.verdict/v1",
              criterionId: entry[1],
              verdict: "weak",
              evidenceIds: [item.id],
              rationale: "The visible function returns its input.",
            })),
            summary: [
              {
                text: "The function returns all items.",
                criterionIds: [criterion],
                problemIds: ["limit"],
                evidenceIds: [item.id],
              },
            ],
            problems: [
              {
                id: "limit",
                criterionId: criterion,
                title: "Unbounded result",
                severity: "medium",
                condition: "Large input",
                impact: "Large output",
                rationale: "The array is returned directly.",
                evidenceIds: [item.id],
                locations: [
                  { itemId: item.id, startLine: item.startLine, endLine: item.startLine },
                ],
                attribution: "not_applicable",
              },
            ],
            pending: partial
              ? [
                  {
                    id: "pending-1",
                    criterionId: criterion,
                    question: "What is the intended limit?",
                    reason: "The target does not specify one.",
                    evidenceIds: [item.id],
                  },
                ]
              : [],
            followUps: [],
          };
        } else {
          const current = session.snapshot();
          const problem = current.reviewTurns.findLast((turn) => turn.evaluation)?.evaluation
            ?.report?.result?.problems[0];
          if (!problem) throw new Error("Missing evaluated problem");
          response = {
            schema: "lorelum.judge.code-suggestion-result/v1",
            suggestions: [
              {
                id: "suggestion-1",
                problemId: problem.id,
                evidenceIds: problem.evidenceIds,
                location: problem.locations[0],
                category: "required",
                problem: "Unbounded result",
                priorityRationale: "Large output",
                direction: "Consider a limit",
                impact: "Less output",
                checks: ["Check large input"],
                uncertainPremises: [],
                alternatives: [],
              },
            ],
            omissions: [],
          };
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
      },
    });
    const session = new SessionRouter({
      configuredModel: {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "review-test-private-key",
        config: { model: "review-model", temperature: 0.3 },
      },
    });

    try {
      const selected = await call(session, "model.configured", {});
      const selectionId = selectedModel(selected.state).selectionId;
      const noEvaluation = await call(session, "planning.fromEvaluation", {
        id: "plan",
        evaluationId: "missing",
        sourceIdentity: "missing",
        text: "Fix the reported issues",
      });
      expect(noEvaluation.ok).toBe(false);
      expect(noEvaluation.error?.message).toBe("A usable evaluation is required for planning");
      expect(decodeWorkspaceCommand("suggestions.start", { selectionId })).toBeNull();
      const target = { kind: "snippet", text: "function list(items) { return items; }" } as const;
      expect(decodeWorkspaceCommand("evaluation.start", { target })).toBeNull();
      expect((await call(session, "evaluation.start", { selectionId: "stale", target })).ok).toBe(
        false,
      );
      expect(
        (await call(session, "evaluation.start", { selectionId, target: "./package.json" })).ok,
      ).toBe(false);
      expect(
        decodeWorkspaceCommand("evaluation.start", {
          selectionId,
          target: { kind: "path", path: "package.json" },
        }),
      ).toBeNull();
      const protectedTarget = await call(session, "evaluation.start", {
        selectionId,
        target: { kind: "snippet", text: "review-test-private-key" },
      });
      expect(protectedTarget.error?.message).toBe("Credential disclosure refused");
      expect(JSON.stringify(protectedTarget)).not.toContain("review-test-private-key");
      expect(requests).toHaveLength(0);
      const ordinaryChat = await call(session, "chat.send", {
        selectionId,
        messages: [{ role: "user", content: "ordinary-chat-unrelated-to-review" }],
      });
      expect(ordinaryChat.ok).toBe(true);
      const command = decodeWorkspaceCommand("evaluation.start", {
        selectionId,
        target,
        paths: ["package.json"],
        context: [{ kind: "snippet", text: "unselected-extra-context" }],
      });
      const started = await session.execute(required(command, "evaluation command"));
      expect(started.ok).toBe(true);
      expect(started.state.evaluation?.status).toBe("running");
      expect(started.state.executionDisclosure).toBeNull();
      let state = await nextState(session, (value) => value.evaluation?.status !== "running");
      expect(state.executionDisclosure).toBeNull();
      expect(requests[0]).toMatchObject({ model: "review-model", temperature: 0.3 });
      expect(JSON.stringify(requests[0])).toContain("function list");
      expect(JSON.stringify(requests)).not.toContain("ordinary-chat-unrelated-to-review");
      expect(JSON.stringify(requests)).not.toContain("unselected-extra-context");
      expect(JSON.stringify(requests)).not.toContain("package.json");
      const evaluation = required(state.reviewTurns[0]?.evaluation, "evaluation turn result");
      const evaluationReport = required(evaluation.report, "evaluation report");
      const evaluationIdentity = required(evaluation.identity, "evaluation identity");
      expect(["completed", "partial"]).toContain(evaluation.status);
      expect(evaluationReport.result?.problems).toHaveLength(1);
      if (partial) expect(evaluation.status).toBe("partial");
      const selection = {
        status: evaluation.status,
        identity: evaluationIdentity,
        reportId: evaluationReport.id,
        sourceIdentity: evaluationReport.sourceIdentity,
      };
      expect(state.evaluation).toEqual(selection);
      const wrongTarget = await call(session, "planning.fromEvaluation", {
        id: "wrong-target",
        evaluationId: evaluationReport.id,
        sourceIdentity: evaluationReport.sourceIdentity,
        text: "请根据 https://github.com/other/project/pull/9 制定计划",
      });
      expect(wrongTarget.ok).toBe(false);
      expect(wrongTarget.error?.message).toContain("pull request must be read");
      const staleEvaluation = await call(session, "planning.fromEvaluation", {
        id: "stale-evaluation",
        text: "Fix the issues",
        evaluationId: "previous-result",
        sourceIdentity: evaluationReport.sourceIdentity,
      });
      expect(staleEvaluation.ok).toBe(false);
      expect(staleEvaluation.error?.message).toBe(
        "Evaluation identity does not match the current planning source",
      );
      const missingWorkspace = await call(session, "planning.fromEvaluation", {
        id: "missing-workspace",
        text: "Fix the issues",
        evaluationId: evaluationReport.id,
        sourceIdentity: evaluationReport.sourceIdentity,
        paths: ["not-discovered.ts"],
      });
      expect(missingWorkspace.ok).toBe(false);
      expect(missingWorkspace.error?.message).toBe("Invalid selected project paths");
      const created = await call(session, "planning.fromEvaluation", {
        id: "review-plan",
        text: "Fix the reported issues",
        evaluationId: evaluationReport.id,
        sourceIdentity: evaluationReport.sourceIdentity,
        conversation: '[{"role":"user","content":"Preserve result ordering"}]',
        materials: "The maximum is 20 items.",
      });
      expect(created.ok).toBe(true);
      expect(created.state.disclosure).toBeNull();
      expect(requests).toHaveLength(2);
      const preview = await call(session, "planning.preview", {
        identity: required(created.state.planningSessionIdentity, "planning session identity"),
      });
      expect(preview.ok).toBe(true);
      expect(preview.state.disclosure?.authorized).toBe(false);
      expect(preview.state.disclosure?.request.task.text).toBe("Fix the reported issues");
      expect(
        preview.state.disclosure!.request.sources.find((source) => source.id === "conversation")
          ?.content,
      ).toContain("Preserve result ordering");
      expect(
        preview.state.disclosure!.request.sources.find((source) => source.id === "material")
          ?.content,
      ).toBe("The maximum is 20 items.");
      const reference = preview.state.disclosure!.request.sources.find(
        (source) => source.kind === "reference",
      )!;
      expect(reference.kind).toBe("reference");
      expect(reference.locator).toBe(`evaluation:${evaluationReport.id}`);
      expect(reference.version).toBe(evaluationReport.sourceIdentity);
      expect(JSON.parse(reference.content)).toEqual({
        status: evaluationReport.status,
        request: evaluationReport.request,
        source: evaluationReport.source,
        result: evaluationReport.result,
        issues: evaluationReport.issues,
        limitations: evaluationReport.limitations,
      });
      expect(requests).toHaveLength(2);
      expect(
        (await call(session, "suggestions.start", { selectionId, evaluationIdentity: "stale" })).ok,
      ).toBe(false);
      expect(requests).toHaveLength(2);
      const startedSuggestions = await call(session, "suggestions.start", {
        selectionId,
        evaluationIdentity,
      });
      expect(startedSuggestions.ok).toBe(true);
      expect(startedSuggestions.state.reviewTurns[1]?.suggestions?.status).toBe("running");
      expect(startedSuggestions.state.plan).toBeNull();
      expect(startedSuggestions.state.disclosure).toBeNull();
      expect(
        (await call(session, "planning.authorize", approvalFor(preview.state.disclosure!.identity)))
          .ok,
      ).toBe(false);
      expect(startedSuggestions.state.executionDisclosure).toBeNull();
      state = await nextState(
        session,
        (value) => value.reviewTurns[1]?.suggestions?.status !== "running",
      );
      const advice = required(state.reviewTurns[1]?.suggestions, "standalone suggestions");
      expect(["completed", "partial"]).toContain(advice.status);
      expect(advice.report?.evaluationIdentity).toBe(evaluationIdentity);
      expect(state.evaluation).toEqual(selection);
      expect(state.reviewTurns[0]?.suggestions).toBeNull();
      expect(state.reviewTurns[1]?.evaluation).toBeNull();
      expect(state.reviewTurns[0]?.evaluation?.report).toEqual(evaluationReport);
      const wire = JSON.stringify(state);
      for (const value of [
        evaluationReport,
        required(evaluation.text, "rendered evaluation"),
        required(advice.report, "suggestions report"),
        required(advice.text, "rendered suggestions"),
        state.reviewTurns[0]!.progress,
        state.reviewTurns[1]!.progress,
        "ordinary-chat-unrelated-to-review",
        "Ordinary reply",
      ]) {
        expect(wire.split(JSON.stringify(value))).toHaveLength(2);
      }
      expect(JSON.stringify(requests.at(-1))).toContain("limit");
      const withAdvice = await call(session, "planning.fromEvaluation", {
        id: "with-advice",
        text: "按建议修复",
        evaluationId: evaluationReport.id,
        sourceIdentity: evaluationReport.sourceIdentity,
      });
      expect(withAdvice.ok).toBe(true);
      const advicePreview = await call(session, "planning.preview", {
        identity: required(withAdvice.state.planningSessionIdentity, "planning session identity"),
      });
      const adviceSource = advicePreview.state.disclosure!.request.sources.find(
        (source) => source.id === "suggestions",
      );
      expect(adviceSource?.kind).toBe("reference");
      expect(JSON.parse(adviceSource!.content).result).toEqual(advice.report?.result);
      expect(requests).toHaveLength(3);
      const chatPreview = await call(session, "chat.preview", { messages: connectionTestMessages });
      const chatApproval = approvalFor(
        required(chatPreview.state.chatDisclosure, "chat preview").identity,
      );
      expect((await call(session, "chat.authorize", chatApproval)).ok).toBe(true);
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = (async () =>
          new Response("not found", { status: 404 })) as unknown as typeof globalThis.fetch;
        const switched = await call(session, "planning.fromPullRequest", {
          id: "other-pull",
          text: "Plan another PR",
          url: "https://github.com/other/project/pull/9",
        });
        expect(switched.ok).toBe(false);
        expect(switched.state.evaluation).toBeNull();
        expect(switched.state.reviewTurns).toEqual(state.reviewTurns);
        expect(switched.state.disclosure).toBeNull();
        expect(switched.state.chatDisclosure).toBeNull();
        expect((await call(session, "chat.generate", chatApproval)).ok).toBe(false);
        const stalePlan = await call(session, "planning.fromEvaluation", {
          id: "old-review",
          text: "Use the previous review",
          evaluationId: evaluationReport.id,
          sourceIdentity: evaluationReport.sourceIdentity,
        });
        expect(stalePlan).toMatchObject({
          ok: false,
          error: { message: "A usable evaluation is required for planning" },
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
      const snapshots: [string | undefined, string | undefined][] = [];
      let cancelled: Promise<ActionResult> | undefined;
      let stale: Promise<ActionResult> | undefined;
      const unsubscribe = session.subscribe((event) => {
        const current = session.snapshot();
        const suggestionsStatus = current.reviewTurns.at(-1)?.suggestions?.status;
        snapshots.push([current.evaluation?.status, suggestionsStatus]);
        const checked = validateWorkflowSessionEvent(event);
        if (
          !partial &&
          suggestionsStatus === "running" &&
          checked.ok &&
          checked.value.stage === "started"
        ) {
          stale = call(session, "suggestions.cancel", {
            identity: startedSuggestions.state.activeRuns.review!.identity,
          });
          cancelled = call(session, "suggestions.cancel", {
            identity: current.activeRuns.review!.identity,
          });
        }
      });
      const restarted = await call(session, "evaluation.start", {
        selectionId,
        target: { kind: "snippet", text: "function updated() {}" },
        includeSuggestions: true,
      });
      expect(restarted.state.plan).toBeNull();
      expect(restarted.state.disclosure).toBeNull();
      expect(
        (
          await call(
            session,
            "planning.authorize",
            approvalFor(advicePreview.state.disclosure!.identity),
          )
        ).ok,
      ).toBe(false);
      expect(restarted.ok).toBe(true);
      const chained = await nextState(
        session,
        (value) => value.reviewTurns.at(-1)?.progress.endedAt !== undefined,
      );
      if (!partial) {
        const rejected = await stale;
        expect(rejected?.ok).toBe(false);
        expect(rejected?.state.reviewTurns.at(-1)?.suggestions?.status).toBe("running");
      }
      unsubscribe();
      const chainedEvaluation = required(chained.evaluation, "selected evaluation");
      const chainedAdvice = required(chained.reviewTurns.at(-1)?.suggestions, "chained advice");
      expect(["completed", "partial"]).toContain(chainedEvaluation.status);
      expect(snapshots[0]).toEqual(["running", undefined]);
      expect(snapshots[1]).toEqual([chainedEvaluation.status, "running"]);
      expect(snapshots[2]).toEqual([chainedEvaluation.status, "running"]);
      if (partial) {
        expect(["partial", "completed"]).toContain(chainedAdvice.status);
        const chainedIdentity = required(chainedEvaluation.identity, "chained evaluation identity");
        expect(chainedAdvice.report?.evaluationIdentity).toBe(chainedIdentity);
        expect(requests).toHaveLength(6);
      } else {
        expect((await cancelled)?.ok).toBe(true);
        expect(chainedAdvice.status).toBe("cancelled");
        expect(chainedEvaluation.identity).toBeTruthy();
        expect(requests).toHaveLength(5);
      }
      expect(chained.executionDisclosure).toBeNull();
      expect(JSON.stringify(state)).not.toContain("review-test-private-key");
      const reselected = await call(session, "model.configured", {});
      expect(selectedModel(reselected.state).selectionId).not.toBe(selectionId);
      expect(reselected.state.evaluation).toEqual(chained.evaluation);
      expect(reselected.state.reviewTurns).toEqual(chained.reviewTurns);
      const rotated = await call(session, "model.configure", {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        model: "review-model",
        apiKey: "problems",
      });
      expect(rotated.ok).toBe(true);
      const raw =
        rotated.state.reviewTurns[0]?.evaluation?.report?.execution?.attempts[0]?.rawResult;
      expect(raw).toMatchObject({ "[redacted]": [{ id: "limit" }] });
      expect(raw).not.toHaveProperty("problems");
    } finally {
      server.stop(true);
    }
  },
);

test("review cancellation emits terminal statuses before the first model call", async () => {
  const session = new SessionRouter({
    configuredModel: {
      endpoint: "http://127.0.0.1:1/v1",
      config: { model: "review-model" },
    },
  });
  const selected = await call(session, "model.configured", {});
  let cancellation: Promise<ActionResult> | undefined;
  const unsubscribe = session.subscribe((event) => {
    const current = session.snapshot();
    const checked = validateWorkflowSessionEvent(event);
    if (current.evaluation?.status === "running" && checked.ok && checked.value.stage === "started")
      cancellation = call(session, "evaluation.cancel", {
        identity: current.activeRuns.review!.identity,
      });
  });
  const started = await call(session, "evaluation.start", {
    selectionId: selectedModel(selected.state).selectionId,
    target: { kind: "snippet", text: "const x = 1;" },
    includeSuggestions: true,
  });
  const cancelled = await cancellation;
  expect(started.ok).toBe(true);
  expect(cancelled?.ok).toBe(true);
  expect(cancelled?.state.evaluation?.status).toBe("cancelled");
  expect(cancelled?.state.executionDisclosure).toBeNull();
  expect(cancelled?.state).toMatchObject({
    reviewTurns: [
      {
        userText: "const x = 1;",
        evaluation: { status: "cancelled" },
        suggestions: { status: "cancelled", issues: [{ code: "evaluation_cancelled" }] },
        progress: { operations: [] },
      },
    ],
  });
  expect(decodeWorkspaceCommand("evaluation.cancel", {})).toBeNull();
  unsubscribe();
});
test.each([503, 429])(
  "HTTP %d in preparation terminates chained suggestions without an extra model call",
  async (status) => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return new Response("private provider review failure", { status });
      },
    });
    try {
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          config: { model: "review-model" },
        },
      });
      const selected = await call(session, "model.configured", {});
      const finished = Promise.withResolvers<void>();
      const unsubscribe = session.subscribe(() => {
        const state = session.snapshot();
        if (state.reviewTurns[0]?.suggestions?.status === "failed") finished.resolve();
      });
      const started = await call(session, "evaluation.start", {
        selectionId: selectedModel(selected.state).selectionId,
        target: { kind: "snippet", text: "const x = 1;" },
        includeSuggestions: true,
      });
      expect(started.ok).toBe(true);
      await finished.promise;
      const result = session.snapshot();
      expect(result.reviewTurns[0]?.evaluation?.report?.status).toBe("failed");
      expect(result.evaluation?.identity).toBeNull();
      expect(result.executionDisclosure).toBeNull();
      expect(JSON.stringify(result)).toContain(`HTTP ${status}`);
      if (status === 429) {
        const diagnostic = result.reviewTurns[0]?.evaluation?.issues?.findLast(
          (issue) => issue.code === "http_error",
        );
        expect(diagnostic?.message).toContain("准备证据");
        expect(diagnostic?.message).toContain("上游限流原因未知");
        expect(diagnostic?.message).not.toMatch(/配额|余额|请求 ID|秒后重试/);
        expect(result.reviewTurns[0]?.canRetryFormal).toBe(false);
      }
      expect(JSON.stringify(result)).not.toContain("private provider review failure");
      expect(result).toMatchObject({
        reviewTurns: [
          {
            kind: "evaluation",
            suggestions: { status: "failed", issues: [{ code: "evaluation_unusable" }] },
            progress: { operations: [{ kind: "model", status: "failed", httpStatus: status }] },
          },
        ],
      });
      const planning = await call(session, "planning.fromEvaluation", {
        id: "plan",
        evaluationId: "missing",
        sourceIdentity: "missing",
        text: "Fix the issues",
      });
      expect(planning.ok).toBe(false);
      expect(planning.error?.message).toBe("A usable evaluation is required for planning");
      expect(requests).toBe(1);
      unsubscribe();
    } finally {
      server.stop(true);
    }
  },
);
