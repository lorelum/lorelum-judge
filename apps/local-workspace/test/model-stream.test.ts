import { expect, test } from "bun:test";
import { createConfiguredModel, type ObservedModelPort } from "../src/model.js";

test("the workspace host requests SSE and returns one ordinary model response", async () => {
  const received: Array<{ path: string; authorization: string | null; body: unknown }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      });
      return new Response(
        'data: {"choices":[{"delta":{"reasoning_content":"never expose this","content":"code "}}]}\n\n' +
          'data: {"model":"demo","choices":[{"delta":{"content":"review"},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    const host = createConfiguredModel({
      endpoint: new URL("/v1", server.url).href,
      apiKey: "host-only-key",
      config: { model: "demo", temperature: 0 },
    });
    const messages = [{ role: "user" as const, content: "approved review" }];
    const result = await host.model.generate({
      runId: "workspace-stream",
      stepIndex: 0,
      signal: new AbortController().signal,
      tools: [],
      messages,
    });
    expect(received).toEqual([
      {
        path: "/v1/chat/completions",
        authorization: "Bearer host-only-key",
        body: {
          messages,
          model: "demo",
          temperature: 0,
          stream: true,
          stream_options: { include_usage: true },
        },
      },
    ]);
    expect(result).toEqual({
      kind: "message",
      content: "code review",
      metadata: {
        provider: "openai-compatible",
        model: "demo",
        finishReason: "stop",
        status: "200",
      },
    });
  } finally {
    server.stop(true);
  }
});

test("model observations report headers and first public text before completion, isolated from concurrent chat", async () => {
  const headersSeen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const firstTextSeen = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { messages } = await request.json();
      if (messages[0].content === "chat")
        return Response.json({ choices: [{ message: { content: "chat reply" } }] });
      return new Response(
        new ReadableStream({
          async start(controller) {
            const encode = new TextEncoder();
            controller.enqueue(encode.encode(": connected\n\n"));
            await release.promise;
            controller.enqueue(encode.encode('data: {"choices":[{"delta":{"content":"o"}}]}\n\n'));
            await finish.promise;
            controller.enqueue(
              encode.encode(
                'data: {"choices":[{"delta":{"content":"k"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream", "x-request-id": "req-abcd" } },
      );
    },
  });
  const observed: string[] = [];
  try {
    const host = createConfiguredModel({ endpoint: server.url.href, config: { model: "test" } });
    const generate = (text: string, observer?: Parameters<ObservedModelPort["generate"]>[1]) =>
      host.model.generate(
        {
          runId: text,
          stepIndex: 0,
          tools: [],
          signal: AbortSignal.timeout(3000),
          messages: [{ role: "user", content: text }],
        },
        observer,
      );
    const formal = generate("sample", {
      onHeaders(status, format, id) {
        observed.push(`${status} ${format} ${id}`);
        headersSeen.resolve();
      },
      onFirstText() {
        observed.push("first text");
        firstTextSeen.resolve();
      },
    });
    await headersSeen.promise;
    expect(await generate("chat")).toMatchObject({ content: "chat reply" });
    expect(observed).toEqual(["200 SSE req-abcd"]);
    release.resolve();
    await Promise.race([firstTextSeen.promise, formal]);
    expect(observed).toEqual(["200 SSE req-abcd", "first text"]);
    finish.resolve();
    expect(await formal).toMatchObject({ content: "ok" });
    expect(observed).toEqual(["200 SSE req-abcd", "first text"]);
  } finally {
    release.resolve();
    finish.resolve();
    server.stop(true);
  }
});

test("only validated public text and allowlisted nonsecret header IDs reach observers", async () => {
  const key = "deadbeef";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { messages } = await request.json();
      if (messages[0].content === "json")
        return Response.json(
          { id: "req-feed", choices: [{ message: { content: "ok" } }] },
          {
            headers: { "x-request-id": "arbitrary-token", "x-custom-id": "req-abcd" },
          },
        );
      return new Response(
        ": heartbeat\n\n" +
          'data: {"choices":[{"delta":{"reasoning_content":"private","content":""},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
        {
          headers: { "content-type": "text/event-stream", "x-request-id": `req-${key}` },
        },
      );
    },
  });
  try {
    const host = createConfiguredModel({
      endpoint: server.url.href,
      apiKey: key,
      config: { model: "test" },
    });
    const events: unknown[] = [];
    const generate = (text: string) =>
      host.model.generate(
        {
          runId: text,
          stepIndex: 0,
          tools: [],
          signal: AbortSignal.timeout(3000),
          messages: [{ role: "user", content: text }],
        },
        {
          onHeaders: (...headers) => events.push(headers),
          onFirstText: () => events.push([]),
        },
      );
    await expect(generate("reasoning")).rejects.toMatchObject({ code: "empty_response" });
    expect(events).toEqual([[200, "SSE", undefined]]);
    await expect(generate("json")).resolves.toMatchObject({ content: "ok" });
    expect(events).toEqual([[200, "SSE", undefined], [200, "JSON", undefined], []]);
  } finally {
    server.stop(true);
  }
});
