import { expect, test } from "bun:test";
import { codeEvaluationReportIdentity } from "@lorelum/judge-protocol";
import {
  DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION,
  PROVIDER_ADAPTER_VERSION,
} from "@lorelum/provider-openai-compatible";
import { reviewDiagnostic } from "../src/review-diagnostic.js";
import type { ReviewTrace } from "../src/review-trace.js";
import { SessionRouter } from "../src/session.js";
import { decodeWorkspaceCommand } from "../src/workspace-actions.js";
import { call, nextState, selectedModel } from "./session-fixtures.js";

const flashModel = "deepseek-v4.1-flash";

test.each([
  { failure: "network", model: flashModel, requested: undefined, effective: "standard" },
  { failure: "429", model: flashModel, requested: "standard", effective: "standard" },
  { failure: "stream-error", model: flashModel, requested: "fast", effective: "fast" },
  { failure: "after-first-text", model: flashModel, requested: "fast", effective: "fast" },
  { failure: "malformed", model: flashModel, requested: "fast", effective: "fast" },
  { failure: "oversized-stream", model: flashModel, requested: "standard", effective: "standard" },
  { failure: "empty", model: flashModel, requested: "fast", effective: "fast" },
  {
    failure: "network",
    model: `${flashModel}-custom`,
    requested: undefined,
    effective: "standard",
  },
] as const)(
  "retries the original formal transport across failure and pinned host restore: %o",
  async ({ failure, model, requested, effective }) => {
    const originalFetch = globalThis.fetch;
    const checkpoints: ReviewTrace[] = [];
    const options = {
      configuredModel: { endpoint: "https://review.example/v1", config: { model } },
      writeReviewTrace: (trace: ReviewTrace) => checkpoints.push(structuredClone(trace)),
    };
    const session = new SessionRouter(options);
    const preview = new SessionRouter(options);
    const different = new SessionRouter({
      configuredModel: { ...options.configuredModel, endpoint: "https://other.example/v1" },
    });
    const bodies: string[] = [];
    let mode: "fail" | "complete" | "block" = "fail";
    const blocked = Promise.withResolvers<void>();
    const awaitTerminal = (router: SessionRouter) =>
      nextState(router, (state) => state.evaluation?.status !== "running");
    globalThis.fetch = Object.assign(
      async (url: URL | Request | string, init?: RequestInit) => {
        expect(String(url)).toBe("https://review.example/v1/chat/completions");
        const body = String(init?.body);
        bodies.push(body);
        const messages = JSON.parse(body).messages as { content: string }[];
        let response: unknown;
        if (messages[0]?.content.includes("You prepare")) {
          response = {
            task: "inspect",
            focus: [],
            standards: ["behavior"],
            requirements: [],
            reads: [],
            excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
              (id) => ({ id, reason: "Only behavior was requested." }),
            ),
          };
        } else {
          if (mode === "fail") {
            if (failure === "network") throw new TypeError("disconnected");
            if (failure === "stream-error")
              return new Response(
                'data: {"error":{"code":"insufficient_quota","message":"private upstream explanation"}}\n\n',
                {
                  headers: { "content-type": "text/event-stream", "x-request-id": "req_abc123" },
                },
              );
            if (failure === "after-first-text") {
              const frames = [
                { choices: [{ index: 0, delta: { content: "private upstream partial output" } }] },
                { error: { code: "insufficient_quota", message: "private upstream explanation" } },
              ];
              return new Response(
                frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
                {
                  headers: { "content-type": "text/event-stream" },
                },
              );
            }
            if (failure === "malformed")
              return new Response("data: {private upstream explanation\n\n", {
                headers: { "content-type": "text/event-stream" },
              });
            if (failure === "oversized-stream")
              return new Response(new Uint8Array(4 * 1024 * 1024 + 1), {
                headers: { "content-type": "text/event-stream", "x-request-id": "req_ab12" },
              });
            if (failure === "empty")
              return Response.json({ choices: [{ message: { content: "" } }] });
            return Response.json(
              { error: { code: "insufficient_quota", message: "private upstream explanation" } },
              {
                status: 429,
                headers: {
                  "Retry-After": "17",
                  "X-Request-ID": "req-94ae322bf3ac4d5eaf9a27058eb80fc6",
                  "X-Private-Header": "private upstream header",
                },
              },
            );
          }
          if (mode === "block") {
            blocked.resolve();
            const { promise, reject } = Promise.withResolvers<never>();
            init?.signal?.addEventListener("abort", () => reject(new Error("stopped")), {
              once: true,
            });
            return promise;
          }
          const id = /<evidence id="([^"]+)"/.exec(messages[1]!.content)![1]!;
          response = {
            schema: "lorelum.judge.review-result/v2",
            verdicts: [
              {
                schema: "lorelum.judge.verdict/v1",
                criterionId: "behavior",
                verdict: "strong",
                evidenceIds: [id],
                rationale: "Returns the supplied value.",
              },
            ],
            summary: [
              {
                text: "The function returns its input.",
                criterionIds: ["behavior"],
                problemIds: [],
                evidenceIds: [id],
              },
            ],
            problems: [],
            pending: [],
            followUps: [],
          };
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      const selected = await call(session, "model.configured", {});
      const turnId = "transport-failure";
      const start = {
        selectionId: selectedModel(selected.state).selectionId,
        target: { kind: "snippet" as const, text: "function id(value) { return value; }" },
      };
      expect(
        decodeWorkspaceCommand("evaluation.start", { ...start, reviewMode: "unknown" }),
      ).toBeNull();
      if (model !== flashModel)
        expect((await call(session, "evaluation.start", { ...start, reviewMode: "fast" })).ok).toBe(
          false,
        );
      expect(bodies).toHaveLength(0);
      await call(session, "evaluation.start", {
        ...start,
        ...(requested === undefined ? {} : { reviewMode: requested }),
        turnId,
      });
      const failed = await awaitTerminal(session);
      const original = failed.reviewTurns[0]!;
      expect(original.reviewMode).toBe(effective);
      expect(original.canRetryFormal).toBe(true);
      expect(original.evaluation!.status).toBe("failed");
      const trace = original.trace!;
      expect(checkpoints.at(-1)).toEqual(trace);
      expect(trace).toMatchObject({
        status: "failed",
        stage: "formal",
        githubRequests: 0,
        modelRequests: 2,
        calls: [
          {
            stage: "preparation",
            format: "JSON",
            httpStatus: 200,
            firstTextAt: expect.any(Number),
            finishedAt: expect.any(Number),
          },
          { stage: "formal", finishedAt: expect.any(Number) },
        ],
      });
      expect(trace.id).not.toBe(turnId);
      const formal = trace.calls[1]!;
      expect(formal.inputChars).toBe(
        JSON.parse(bodies[1]!).messages.reduce(
          (sum: number, m: { content: string }) => sum + m.content.length,
          0,
        ),
      );
      if (failure === "after-first-text") {
        expect(formal).toMatchObject({
          format: "SSE",
          httpStatus: 200,
          firstTextAt: expect.any(Number),
          failureCode: "upstream_error",
          reason: "quota",
        });
        expect(
          checkpoints.some(
            (checkpoint) =>
              checkpoint.calls[1]?.firstTextAt !== undefined &&
              checkpoint.calls[1]?.finishedAt === undefined,
          ),
        ).toBe(true);
      } else expect(formal.firstTextAt).toBeUndefined();
      expect(trace.failureCode).toBe(formal.failureCode);
      if (failure === "network") expect(formal.headersAt).toBeUndefined();
      else {
        expect(
          checkpoints.some(
            ({ calls }) => calls[1]?.headersAt !== undefined && calls[1]?.finishedAt === undefined,
          ),
        ).toBe(true);
        if (failure === "429")
          expect(formal).toMatchObject({
            format: "JSON",
            httpStatus: 429,
            failureCode: "http_error",
            reason: "quota",
            retryAfterSeconds: 17,
            requestId: "req-94ae322bf3ac4d5eaf9a27058eb80fc6",
          });
        if (failure === "stream-error")
          expect(formal).toMatchObject({
            format: "SSE",
            httpStatus: 200,
            failureCode: "upstream_error",
            reason: "quota",
            upstreamCode: "insufficient_quota",
            requestId: "req_abc123",
          });
        if (failure === "malformed")
          expect(formal).toMatchObject({
            format: "SSE",
            httpStatus: 200,
            failureCode: "invalid_response",
            reason: "invalid_json_event",
          });
      }
      expect(JSON.stringify(checkpoints)).not.toMatch(
        /private upstream|review\.example|function id|You prepare|transport-failure/,
      );
      if (failure === "stream-error") {
        const message = original.evaluation?.issues?.find(
          (issue) => issue.code === "upstream_error",
        )?.message;
        expect(message).toContain("HTTP 200");
        expect(message).toContain("上游错误码：insufficient_quota");
        expect(message).toContain("上游报告：配额受限");
        expect(message).toContain("上游请求 ID：req_abc123");
        expect(message).not.toMatch(/HTTP 429|Base URL/);
        expect(JSON.stringify(failed)).not.toContain("private upstream explanation");
      }
      if (failure === "malformed") {
        const message = original.evaluation?.issues?.find(
          (issue) => issue.code === "invalid_response",
        )?.message;
        expect(message).toContain("HTTP 200");
        expect(message).toContain("无法解析的 JSON 事件");
        expect(JSON.stringify(failed)).not.toContain("private upstream explanation");
      }
      if (failure === "oversized-stream") {
        const diagnostic = reviewDiagnostic("evaluation", original.evaluation!, trace);
        expect(formal.failureCode).toBe("invalid_response");
        expect(formal.reason).toBe("response_byte_limit");
        expect(formal.firstTextAt).toBeUndefined();
        expect(original.evaluation?.issues?.[0]?.message).toContain("4 MiB");
        for (const fact of ["HTTP 200", "4 MiB", "未记录到可显示的正文", "req_ab12"])
          expect(diagnostic).toContain(fact);
        expect(diagnostic).not.toMatch(/没有保留|没有记录更具体/);
      }
      if (failure === "429") {
        expect(original).toMatchObject({
          id: turnId,
          progress: {
            modelRequests: 2,
            operations: [
              { kind: "model", status: "completed" },
              { kind: "model", status: "failed", httpStatus: 429 },
            ],
          },
        });
        expect(original.progress.operations[1]?.label).toContain("正式评价");
        const diagnostic = original.evaluation?.issues?.findLast(
          (issue) => issue.code === "http_error",
        );
        expect(diagnostic?.message).toContain("正式评价：模型服务返回 HTTP 429");
        expect(diagnostic?.message).toContain("上游报告：配额受限");
        expect(diagnostic?.message).toContain("17 秒后重试");
        expect(diagnostic?.message).toContain("上游请求 ID：req-94ae322bf3ac4d5eaf9a27058eb80fc6");
        expect(JSON.stringify(failed)).not.toContain("private upstream");
      }
      const report = original.evaluation!.report!;
      expect(report.execution?.instrument.method).toMatchObject({
        provider: {
          adapterVersion:
            effective === "fast"
              ? DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION
              : PROVIDER_ADAPTER_VERSION,
        },
      });
      for (const serialized of bodies) {
        const body = JSON.parse(serialized);
        expect(body).toMatchObject({
          model,
          stream: true,
          stream_options: { include_usage: true },
        });
        expect(body).not.toHaveProperty("max_tokens");
        if (effective === "fast") expect(body.thinking).toEqual({ type: "disabled" });
        else expect(body).not.toHaveProperty("thinking");
      }
      const digest = codeEvaluationReportIdentity(report);
      if (!digest.ok) throw new Error("Missing identity for the failed report");
      const restore = {
        report,
        reportIdentity: digest.identity,
        turnId,
        progress: original.progress,
      };
      expect(bodies).toHaveLength(2);
      expect(decodeWorkspaceCommand("evaluation.retry", { turnId, target: "override" })).toBeNull();
      expect(
        decodeWorkspaceCommand("evaluation.retry", { turnId, reviewMode: "standard" }),
      ).toBeNull();
      await call(preview, "model.configured", {});
      expect((await call(preview, "evaluation.retry", { turnId })).ok).toBe(false);
      expect(decodeWorkspaceCommand("evaluation.restore", restore)).toBeNull();
      expect(() =>
        preview.restoreFailedEvaluation({ ...restore, reportIdentity: "wrong" }),
      ).toThrow();
      await call(different, "model.configured", {});
      expect(() => different.restoreFailedEvaluation(restore)).toThrow();
      const drift = structuredClone(report);
      drift.execution!.inputIdentity = `sha256:${"0".repeat(64)}`;
      const changed = codeEvaluationReportIdentity(drift);
      if (!changed.ok) throw new Error("Expected an internally shaped report");
      expect(() =>
        preview.restoreFailedEvaluation({
          ...restore,
          report: drift,
          reportIdentity: changed.identity,
        }),
      ).toThrow("cannot be reproduced");
      preview.restoreFailedEvaluation(restore);
      const restoredIssues = preview.snapshot().reviewTurns[0]?.evaluation?.issues;
      if (failure === "stream-error" || failure === "malformed") {
        const message = restoredIssues?.[0]?.message;
        expect(message).toContain("HTTP 200");
        expect(message).toContain(
          failure === "stream-error" ? "响应正文中报告了错误" : "没有记录更具体的原因",
        );
        expect(message).not.toMatch(/HTTP 429|Base URL|insufficient_quota/);
      }
      expect(preview.snapshot().reviewTurns[0]?.progress).toEqual(original.progress);
      expect(preview.snapshot().reviewTurns[0]?.reviewMode).toBe(effective);
      expect(() => preview.restoreFailedEvaluation(restore)).toThrow();
      expect(bodies).toHaveLength(2);

      mode = "complete";
      expect((await call(session, "evaluation.retry", { turnId })).ok).toBe(true);
      const retried = await awaitTerminal(session);
      expect(retried.reviewTurns[0]).toEqual(original);
      const turn = retried.reviewTurns[1]!;
      expect(turn.reviewMode).toBe(effective);
      expect(turn.retryOf).toBe(turnId);
      expect(turn.trace?.id).not.toBe(trace.id);
      expect(turn.trace).toMatchObject({
        stage: "validation",
        status: "completed",
        modelRequests: 1,
        githubRequests: 0,
        calls: [
          { stage: "formal", firstTextAt: expect.any(Number), finishedAt: expect.any(Number) },
        ],
      });
      expect(turn.canRetryFormal).toBe(false);
      expect(turn.progress).toMatchObject({ modelRequests: 1, githubRequests: 0 });
      expect(turn.progress.operations[0]?.label).toContain("正式评价");
      const next = turn.evaluation!.report!;
      expect(next.status).toBe("completed");
      expect(next.plan).toEqual(report.plan);
      expect(next.source).toEqual(report.source);
      expect(next.preparation).toEqual(report.preparation);
      expect(next.execution?.instrumentIdentity).toBe(report.execution?.instrumentIdentity);
      expect(next.execution?.attempts[0].evidenceBundle).toEqual(
        report.execution?.attempts[0].evidenceBundle,
      );
      expect(next.execution?.attempts[0].id).not.toBe(report.execution?.attempts[0].id);
      expect(next.limitations.join(" ")).toContain("未重新核验");
      expect(bodies).toHaveLength(3);
      expect(bodies[2]).toBe(bodies[1]);
      expect((await call(session, "evaluation.retry", { turnId: turn.id })).ok).toBe(false);

      mode = "block";
      expect((await call(preview, "evaluation.retry", { turnId })).ok).toBe(true);
      await blocked.promise;
      expect((await call(preview, "evaluation.retry", { turnId })).ok).toBe(false);
      expect(bodies[3]).toBe(bodies[1]);
      expect(checkpoints.at(-1)).toMatchObject({
        status: "running",
        stage: "formal",
        calls: [{ stage: "formal" }],
      });
      const cancelled = await call(preview, "review.cancel", {
        identity: preview.snapshot().activeRuns.review!.identity,
      });
      expect(cancelled.state.reviewTurns[1]?.evaluation?.status).toBe("cancelled");
      expect(cancelled.state.reviewTurns[1]?.trace).toMatchObject({
        status: "cancelled",
        stage: "formal",
        calls: [{ stage: "formal", failureCode: "cancelled" }],
      });
      const changedModel = await call(session, "model.configured", {});
      expect(changedModel.state.reviewTurns[0]?.canRetryFormal).toBe(false);
      expect((await call(session, "evaluation.retry", { turnId })).ok).toBe(false);
      expect(bodies).toHaveLength(4);
    } finally {
      await Promise.all([session.close(), preview.close(), different.close()]);
      globalThis.fetch = originalFetch;
    }
  },
);
