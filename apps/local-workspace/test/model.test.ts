import { describe, expect, test } from "bun:test";
import { PlanningSession } from "@lorelum/judge-workflow";
import { createConfiguredModel, createOfflineModel } from "../src/model.js";

const signal = new AbortController().signal;
describe("local workspace model ports", () => {
  test("offline planning uses the selected file and explicit revision", async () => {
    const model = createOfflineModel({
      targetPath: "src/note.txt",
      replacement: "updated",
      checkDescription: "verify file",
    });
    const task = {
      schema: "lorelum.judge.task-contract/v1" as const,
      id: "task",
      taskClass: "code",
      text: "Update my note",
    };
    const sources = [
      {
        id: "request",
        kind: "user" as const,
        locator: "user",
        version: "1",
        content: task.text,
        status: "available" as const,
      },
    ];
    const session = new PlanningSession("plan", { task, sources });
    const preview = session.previewModelDisclosure(model, "Keep the change focused");
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    if (!grant.ok) throw new Error("disclosure rejected");
    const result = await session.generate({
      model,
      runId: "offline",
      signal,
      instructions: "Keep the change focused",
      disclosureIdentity: grant.value,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("planning failed");
    expect(result.value.plan.scope).toEqual(["src/note.txt"]);
    expect(result.value.plan.steps[0]?.description).toBe("Keep the change focused");
    expect(result.value.acceptanceProposed).toBe(true);
  });

  test.each([false, true])(
    "fixed endpoint and generation settings also apply to fast review (fast: %s)",
    async (fast) => {
      const modelName = fast ? "deepseek-v4.1-flash" : "demo";
      let calls = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          calls++;
          const body = (await request.json()) as {
            model: string;
            temperature: number;
            thinking?: unknown;
          };
          expect(body.model).toBe(modelName);
          expect(body.temperature).toBe(0);
          expect(body.thinking).toEqual(fast ? { type: "disabled" } : undefined);
          return Response.json({
            choices: [{ message: { content: "real transport" }, finish_reason: "stop" }],
          });
        },
      });
      try {
        const fixed = createConfiguredModel({
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          config: { model: modelName, temperature: 0 },
        });
        const model = fast ? fixed.fastReviewModel : fixed.model;
        if (!model) throw new Error("Missing expected model port");
        const request = {
          runId: "test",
          stepIndex: 0,
          signal,
          tools: [],
          messages: [{ role: "user" as const, content: "hello" }],
        };
        const response = await model.generate(request);
        expect(response.kind).toBe("message");
        const reordered = await model.generate({
          ...request,
          config: { temperature: 0, model: modelName },
        });
        expect(reordered.kind).toBe("message");
        await expect(model.generate({ ...request, config: { model: "other" } })).rejects.toThrow(
          "differs",
        );
        expect(calls).toBe(2);
      } finally {
        server.stop(true);
      }
    },
  );

  test.each([false, true])("never redirects the approved message (fast: %s)", async (fast) => {
    const visited: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        visited.push(url.pathname);
        return url.pathname === "/v1/chat/completions"
          ? Response.redirect(new URL("/other", url), 307)
          : Response.json({ choices: [{ message: { content: "unexpected redirect" } }] });
      },
    });
    try {
      const fixed = createConfiguredModel({
        endpoint: new URL("/v1", server.url).href,
        config: { model: "deepseek-v4.1-flash" },
      });
      const model = fast ? fixed.fastReviewModel : fixed.model;
      if (!model) throw new Error("Missing expected model port");
      await expect(
        model.generate({
          runId: "redirect",
          stepIndex: 0,
          signal,
          tools: [],
          messages: [{ role: "user", content: "approved message" }],
        }),
      ).rejects.toThrow();
      expect(visited).toEqual(["/v1/chat/completions"]);
    } finally {
      server.stop(true);
    }
  });
});
