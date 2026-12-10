import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { reviewMethod } from "../src/formal-retry.js";
import { createConfiguredModel } from "../src/model.js";
import { type ReviewTestState, runReviewTest } from "../src/review-test.js";
import { REVIEW_TEST_CODE } from "../src/review-test-sample.js";
import { SessionRouter } from "../src/session.js";
import { decodeWorkspaceCommand } from "../src/workspace-actions.js";
import { call, selectedModel } from "./session-fixtures.js";

const configuredModel = { endpoint: "https://probe.example/v1", config: { model: "probe-model" } };

async function withTransport(
  respond: (
    body: { messages: { role: string; content: string }[] },
    init?: RequestInit,
  ) => Response | Promise<Response>,
  work: () => Promise<void>,
) {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(`${configuredModel.endpoint}/chat/completions`);
      return respond(JSON.parse(String(init?.body)), init);
    },
    { preconnect: original.preconnect },
  );
  try {
    await work();
  } finally {
    globalThis.fetch = original;
  }
}

function terminal(session: SessionRouter): Promise<ReviewTestState> {
  const { promise, resolve } = Promise.withResolvers<ReviewTestState>();
  const stop = session.subscribe(() => {
    const { reviewTest } = session.snapshot();
    if (reviewTest && reviewTest.status !== "running") {
      stop();
      resolve(reviewTest);
    }
  });
  return promise;
}

function validResult(prompt: string) {
  const id = /<evidence id="([^"]+)"/.exec(prompt)![1]!;
  return {
    schema: "lorelum.judge.review-result/v2",
    verdicts: [
      {
        schema: "lorelum.judge.verdict/v1",
        criterionId: "behavior",
        verdict: "strong",
        evidenceIds: [id],
        rationale: "The return statement adds the two parameters.",
      },
    ],
    summary: [
      {
        text: "The sum is returned.",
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

function reply(content: string) {
  return Response.json({
    choices: [{ message: { content, reasoning_content: "private reasoning" } }],
  });
}

test("one explicit selection-bound test sends the sample through formal review without touching chat or evaluation", async () => {
  const session = new SessionRouter({ configuredModel });
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  const history = "private chat material";
  try {
    await withTransport(
      async ({ messages }) => {
        if (messages.at(-1)?.content === history) return reply("private chat answer");
        const prompt = messages[1]!.content;
        requests.push(prompt);
        expect(messages[0]!.content).toContain("You are a code review judge");
        for (const line of REVIEW_TEST_CODE.split("\n")) expect(prompt).toContain(line.trim());
        expect(JSON.stringify(messages)).not.toContain(history);
        await release.promise;
        return reply(JSON.stringify(validResult(prompt)));
      },
      async () => {
        const { selectionId } = selectedModel((await call(session, "model.configured", {})).state);
        const before = (
          await call(session, "chat.send", {
            selectionId,
            messages: [{ role: "user", content: history }],
          })
        ).state;
        expect(before.reviewTest).toBeNull();
        expect((await call(session, "model.reviewTest", { selectionId: "stale" })).ok).toBe(false);
        expect(
          decodeWorkspaceCommand("model.reviewTest", { selectionId, target: history }),
        ).toBeNull();
        expect(requests).toEqual([]);
        const done = terminal(session);
        const started = await call(session, "model.reviewTest", { selectionId });
        expect(started.ok).toBe(true);
        expect(started.state.reviewTest).toMatchObject({ status: "running", stage: "formal" });
        expect((await call(session, "model.reviewTest", { selectionId })).ok).toBe(false);
        expect(
          (
            await call(session, "evaluation.start", {
              selectionId,
              target: { kind: "snippet", text: history },
            })
          ).ok,
        ).toBe(false);
        release.resolve();
        const result = await done;
        expect(result).toMatchObject({
          status: "passed",
          stage: "validation",
          model: "probe-model",
        });
        expect(result.message).toContain("HTTP 200（JSON）");
        expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
        const state = session.snapshot();
        expect(state.chatTurns).toEqual(before.chatTurns);
        expect(state.reviewTurns).toEqual(before.reviewTurns);
        expect(state.evaluation).toEqual(before.evaluation);
        expect(state.executionDisclosure).toEqual(before.executionDisclosure);
        expect(requests).toHaveLength(1);
        for (const hidden of [
          "The sum is returned.",
          "private reasoning",
          "return a + b",
          "lorelum.judge.review-result",
        ])
          expect(JSON.stringify(state)).not.toContain(hidden);
      },
    );
  } finally {
    release.resolve();
    await session.close();
  }
});

test("fixed-sample approval cannot bypass the ordinary credential disclosure guard", async () => {
  // This valid bearer value also appears in the fixed source line.
  const session = new SessionRouter({
    configuredModel: { ...configuredModel, apiKey: "function" },
  });
  let requests = 0;
  try {
    await withTransport(
      () => {
        requests++;
        return reply("unexpected disclosure");
      },
      async () => {
        const { selectionId } = selectedModel((await call(session, "model.configured", {})).state);
        const done = terminal(session);
        expect((await call(session, "model.reviewTest", { selectionId })).ok).toBe(true);
        expect((await done).status).toBe("failed");
        expect(requests).toBe(0);
      },
    );
  } finally {
    await session.close();
  }
});

for (const kind of ["upstream", "http", "not-json", "partial", "no-prose"] as const) {
  test(`a ${kind} response never passes the fixed review`, async () => {
    const session = new SessionRouter({ configuredModel });
    try {
      await withTransport(
        ({ messages }) => {
          if (kind === "upstream" || kind === "http")
            return Response.json(
              {
                error: { code: "insufficient_quota", message: "private upstream detail" },
              },
              { status: kind === "http" ? 403 : 200 },
            );
          if (kind === "not-json") return reply("private upstream detail");
          const result = validResult(messages[1]!.content);
          if (kind === "no-prose") result.summary = [];
          else
            result.summary.push({
              ...result.summary[0]!,
              text: "private upstream detail",
              evidenceIds: ["not-shown"],
            });
          return reply(JSON.stringify(result));
        },
        async () => {
          const { selectionId } = selectedModel(
            (await call(session, "model.configured", {})).state,
          );
          const done = terminal(session);
          expect((await call(session, "model.reviewTest", { selectionId })).ok).toBe(true);
          const state = await done;
          expect(state.status).toBe("failed");
          expect(state.stage).toBe(
            kind === "upstream" || kind === "http" ? "formal" : "validation",
          );
          if (kind === "http") expect(state.message).toContain("HTTP 403");
          if (kind === "upstream") expect(state.message).toContain("insufficient_quota");
          expect(JSON.stringify(state)).not.toContain("private upstream detail");
        },
      );
    } finally {
      await session.close();
    }
  });
}

for (const headers of [false, true]) {
  test(`deadline aborts the selected transport ${headers ? "after" : "before"} headers`, async () => {
    let aborted = false;
    await withTransport(
      (_body, init) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        init!.signal!.addEventListener("abort", () => {
          aborted = true;
          if (!headers) reject(new Error("aborted"));
        });
        if (!headers) return promise;
        return new Response(new ReadableStream<Uint8Array>(), {
          headers: { "content-type": "text/event-stream" },
        });
      },
      async () => {
        const result = await runReviewTest(
          {
            model: createConfiguredModel(configuredModel).model,
            method: reviewMethod(configuredModel),
            signal: new AbortController().signal,
            failureMessage: () => "transport failure",
            validating: () => {},
          },
          150,
        );
        expect(aborted).toBe(true);
        expect(result).toMatchObject({ status: "timed_out", stage: "formal" });
        expect(result.message).toContain(
          headers ? "已收到响应头，时限内未取得完整回复" : "时限内未收到 HTTP 响应头",
        );
        if (headers) expect(result.message).toContain("HTTP 200（SSE）");
      },
    );
  });
}

for (const stop of ["reselect", "close"]) {
  test(`${stop} cancels a pending test and discards its late result`, async () => {
    const session = new SessionRouter({ configuredModel });
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<Response>();
    try {
      await withTransport(
        (_body, init) => {
          started.resolve(init!.signal!);
          return release.promise;
        },
        async () => {
          const { selectionId } = selectedModel(
            (await call(session, "model.configured", {})).state,
          );
          await call(session, "model.reviewTest", { selectionId });
          const signal = await started.promise;
          if (stop === "reselect") await call(session, "model.configured", {});
          else await session.close();
          expect(signal.aborted).toBe(true);
          release.resolve(reply("late result"));
          await setImmediate();
          expect(session.snapshot().reviewTest).toBeNull();
        },
      );
    } finally {
      release.resolve(reply("late result"));
      await session.close();
    }
  });
}
