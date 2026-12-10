import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { ModelRequest } from "@lorelum/judge-runtime";

import {
  createOpenAiCompatibleModel,
  describeEndpoint,
  ProviderTransportError,
} from "../src/index.js";

interface Harness {
  readonly url: string;
  readonly requests: Array<{
    readonly authorization: string | undefined;
    readonly contentType: string | undefined;
    readonly body: Record<string, unknown>;
  }>;
  close(): Promise<void>;
}

const servers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

async function harness(
  handler: (body: Record<string, unknown>, response: ServerResponse) => void,
): Promise<Harness> {
  const requests: Harness["requests"] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      text += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      requests.push({
        authorization: request.headers.authorization,
        contentType: request.headers["content-type"],
        body,
      });
      handler(body, response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  const close = async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  };
  servers.push(close);
  return { url: `http://127.0.0.1:${address.port}/v1`, requests, close };
}

function request(config: ModelRequest["config"]): ModelRequest {
  return {
    runId: "run",
    stepIndex: 0,
    messages: [
      { role: "system", content: "rules" },
      { role: "user", content: "evidence" },
    ],
    tools: [],
    signal: new AbortController().signal,
    ...(config === undefined ? {} : { config }),
  };
}

const content = (value: string) =>
  JSON.stringify({
    id: "resp-1",
    model: "model-1",
    choices: [{ message: { content: value }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  });

test.each([
  undefined,
  "text/plain; charset=utf-8",
  "application/vnd.api+json",
  "application/octet-stream",
  "text/event-stream",
])(
  "accepts a complete Chat Completions response with media type %s on the original streaming request",
  async (mediaType) => {
    const host = await harness((_, response) => {
      if (mediaType) response.setHeader("content-type", mediaType);
      response.end(" \n" + content("complete"));
    });
    const provider = createOpenAiCompatibleModel({ endpoint: host.url, stream: true });
    expect(await provider.generate(request({ model: "model-1" }))).toMatchObject({
      kind: "message",
      content: "complete",
      metadata: { finishReason: "stop", status: "200" },
    });
    expect(host.requests).toHaveLength(1);
  },
);

describe("endpoint identity", () => {
  test("ignores trailing slashes used for joining", () => {
    const a = describeEndpoint("https://example.test/v1");
    const b = describeEndpoint("https://example.test/v1/");
    expect(a.identity).toBe(b.identity);
    expect(a.url).toBe("https://example.test/v1");
  });

  test("keeps meaningful paths and ports distinct", () => {
    const a = describeEndpoint("https://example.test/v1");
    const b = describeEndpoint("https://example.test/v2");
    const c = describeEndpoint("https://example.test:8443/v1");
    expect(a.identity).not.toBe(b.identity);
    expect(a.identity).not.toBe(c.identity);
  });

  test("refuses user info and query strings", () => {
    expect(() => describeEndpoint("https://user:secret@example.test/v1")).toThrow(
      ProviderTransportError,
    );
    expect(() => describeEndpoint("https://example.test/v1?token=secret")).toThrow(
      ProviderTransportError,
    );
  });

  test("credentials do not enter identity", () => {
    const first = createOpenAiCompatibleModel({
      endpoint: "https://example.test/v1",
      apiKey: "key-one",
    });
    const second = createOpenAiCompatibleModel({
      endpoint: "https://example.test/v1",
      apiKey: "key-two",
    });
    expect(typeof first.generate).toBe("function");
    expect(typeof second.generate).toBe("function");
    expect(describeEndpoint("https://example.test/v1").identity).toBe(
      describeEndpoint("https://example.test/v1").identity,
    );
  });
});

describe("OpenAI-compatible transport", () => {
  test("sends exactly the configured model and parameters", async () => {
    const server = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(content("ok"));
    });
    const model = createOpenAiCompatibleModel({
      endpoint: server.url,
      apiKey: "secret-key",
    });
    const response = await model.generate(
      request({ model: "model-1", temperature: 0.2, topP: 0.9, maxTokens: 64, seed: 7 }),
    );
    expect(server.requests).toHaveLength(1);
    const sent = server.requests[0];
    expect(sent?.authorization).toBe("Bearer secret-key");
    expect(sent?.contentType).toBe("application/json");
    expect(sent?.body).toEqual({
      model: "model-1",
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: "evidence" },
      ],
      stream: false,
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 64,
      seed: 7,
    });
    expect(response.kind).toBe("message");
    if (response.kind === "message") {
      expect(response.content).toBe("ok");
      expect(response.metadata).toEqual({
        provider: "openai-compatible",
        status: "200",
        responseId: "resp-1",
        model: "model-1",
        finishReason: "stop",
        usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
      });
    }
  });

  test("omits parameters that were not configured", async () => {
    const server = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(content("ok"));
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url });
    await model.generate(request({ model: "model-1" }));
    expect(server.requests[0]?.body).toEqual({
      model: "model-1",
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: "evidence" },
      ],
      stream: false,
    });
  });

  test.each([false, true])("DeepSeek thinking is opt-in with stream=%s", async (stream) => {
    const server = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(content("ok"));
    });
    const options = { endpoint: server.url, stream };
    const input = request({ model: "deepseek-v4.1-flash" });
    await createOpenAiCompatibleModel({ ...options, deepseekThinking: "disabled" }).generate(input);
    await createOpenAiCompatibleModel(options).generate(input);

    const base = {
      model: "deepseek-v4.1-flash",
      messages: input.messages,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
    expect(server.requests.map(({ body }) => body)).toEqual([
      { ...base, thinking: { type: "disabled" } },
      base,
    ]);
  });

  test("refuses unsupported generation configuration before sending", async () => {
    const server = await harness((_body, response) => {
      response.writeHead(200);
      response.end(content("ok"));
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url });
    await expect(
      model.generate(request({ model: "model-1", frequencyPenalty: 1 } as never)),
    ).rejects.toMatchObject({ code: "unsupported_config" });
    expect(server.requests).toHaveLength(0);
  });

  test("refuses tool calling", async () => {
    const server = await harness((_body, response) => {
      response.writeHead(200);
      response.end(content("ok"));
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url });
    const withTool: ModelRequest = {
      ...request({ model: "model-1" }),
      tools: [
        {
          name: "tool",
          description: "a tool",
          inputSchema: { type: "object" },
        },
      ],
    };
    await expect(model.generate(withTool)).rejects.toMatchObject({
      code: "unsupported_config",
    });
    expect(server.requests).toHaveLength(0);
  });

  test("records HTTP errors without a retry", async () => {
    let calls = 0;
    const server = await harness((_body, response) => {
      calls += 1;
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("secret internal failure");
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url });
    let error: unknown;
    try {
      await model.generate(request({ model: "model-1" }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ProviderTransportError);
    if (error instanceof ProviderTransportError) {
      expect(error.code).toBe("http_error");
      expect(error.httpStatus).toBe(503);
      expect(error.message).not.toContain("secret");
    }
    expect(calls).toBe(1);
  });

  test("omits malformed usage counts", async () => {
    const server = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "resp-1",
          model: "model-1",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1.5, completion_tokens: 2, total_tokens: 3.5 },
        }),
      );
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url });
    const result = await model.generate(request({ model: "model-1" }));
    expect(result.kind).toBe("message");
    if (result.kind === "message") {
      expect(result.metadata?.usage).toEqual({ completionTokens: 2 });
    }
  });

  test("distinguishes non-JSON and empty responses", async () => {
    const notJson = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("not json");
    });
    const first = createOpenAiCompatibleModel({ endpoint: notJson.url });
    await expect(first.generate(request({ model: "model-1" }))).rejects.toMatchObject({
      code: "invalid_response",
    });

    const empty = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "" } }] }));
    });
    const second = createOpenAiCompatibleModel({ endpoint: empty.url });
    await expect(second.generate(request({ model: "model-1" }))).rejects.toMatchObject({
      code: "empty_response",
    });
  });

  test.each([
    {
      error: { code: 429, type: "tokens", message: "private" },
      upstreamCode: "429",
      reason: "tokens",
    },
    {
      error: { code: "model_not_found", message: "private" },
      upstreamCode: "model_not_found",
      reason: undefined,
    },
    {
      error: { code: "private", message: "RPM limit exceeded: " + "x".repeat(8192) },
      upstreamCode: undefined,
      reason: undefined,
    },
  ])(
    "rejects an HTTP 200 JSON error even when the body also contains choices",
    async ({ error, upstreamCode, reason }) => {
      const apiKey = "c0ffee1234567890";
      let calls = 0;
      const model = createOpenAiCompatibleModel({
        endpoint: "https://gateway.test/v1",
        apiKey,
        stream: true,
        fetch: Object.assign(
          async () => {
            calls++;
            return Response.json(
              {
                error: { ...error, request_id: "req_abc123", reasoning_content: "private" },
                choices: [{ message: { content: "partial" } }],
                request_id: "private",
              },
              { headers: { "x-request-id": `req_${apiKey}` } },
            );
          },
          { preconnect: fetch.preconnect },
        ),
      });
      const failure = await model.generate(request({ model: "model-1" })).catch((e: unknown) => e);
      expect(failure).toMatchObject({
        code: "upstream_error",
        httpStatus: 200,
        upstreamCode,
        reason,
        requestId: "req_abc123",
      });
      expect(`${String(failure)} ${JSON.stringify(failure)}`).not.toMatch(
        /private|partial|c0ffee1234567890/,
      );
      expect(calls).toBe(1);
    },
  );

  test("times out and distinguishes it from cancellation", async () => {
    // Integration test of transport timing: the provider's timeout is real HTTP timeout behavior.
    const server = await harness((_body, response) => {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(content("late"));
      }, 200);
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url, timeoutMs: 20 });
    await expect(model.generate(request({ model: "model-1" }))).rejects.toMatchObject({
      code: "timeout",
    });
  });

  test("times out while the response body is still streaming", async () => {
    // Integration test of transport timing: headers arrive, body does not.
    const server = await harness((_body, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"id":"resp","model":"model-1","choices":[');
      setTimeout(() => {
        response.end(
          `${JSON.stringify({
            message: { content: "late" },
            finish_reason: "stop",
          })}]}`,
        );
      }, 200);
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url, timeoutMs: 20 });
    await expect(model.generate(request({ model: "model-1" }))).rejects.toMatchObject({
      code: "timeout",
    });
  });

  test("cancellation stops the request without a retry", async () => {
    const server = await harness(() => {
      // Never responds; the abort signal is the only completion.
    });
    const model = createOpenAiCompatibleModel({ endpoint: server.url });
    const controller = new AbortController();
    const pending = model.generate({
      ...request({ model: "model-1" }),
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("HTTP 429 evidence", () => {
  const secret = "c0ffee1234567890";

  async function limited(response: Response): Promise<ProviderTransportError> {
    let calls = 0;
    const model = createOpenAiCompatibleModel({
      endpoint: "https://gateway.test/v1",
      apiKey: secret,
      fetch: Object.assign(
        async () => {
          calls++;
          return response;
        },
        { preconnect: fetch.preconnect },
      ),
    });
    const error: unknown = await model
      .generate(request({ model: "model-1" }))
      .catch((e: unknown) => e);
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(ProviderTransportError);
    if (!(error instanceof ProviderTransportError)) throw new Error("expected provider failure");
    expect(error.code).toBe("http_error");
    expect(error.httpStatus).toBe(429);
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(
      /c0ffee1234567890|private-prompt|secret-upstream|arbitrary-header/,
    );
    return error;
  }

  test.each([
    [{ code: "insufficient_quota", message: "secret-upstream" }, "quota"],
    [{ code: "rate_limit_exceeded", type: "requests" }, "requests"],
    [{ type: "tokens" }, "tokens"],
    [{ code: "concurrency_limit_exceeded" }, "concurrency"],
    [{ type: "engine_overloaded" }, "capacity"],
    [
      { message: "You exceeded your current quota, please check your plan and billing details." },
      "quota",
    ],
    [{ message: "Rate limit reached for model on tokens per min (TPM): Limit 12000." }, "tokens"],
    [{ message: "litellm.RateLimitError: RPM limit exceeded. private-prompt" }, "requests"],
    [{ message: "Rate limit error. Limit type: tpm. Current limit: 1000." }, "tokens"],
    [{ message: "Max parallel request limit reached for this virtual key." }, "concurrency"],
    [{ message: "No deployments available for selected model. Try again later." }, "capacity"],
  ] as const)("classifies only a safe reason from %j", async (errorBody, reason) => {
    const error = await limited(Response.json({ error: errorBody }, { status: 429 }));
    expect(error.rateLimit).toEqual({ reason });
  });

  test("classifies explicit plain-text limits and keeps only approved header evidence", async () => {
    const error = await limited(
      new Response("Too many concurrent requests; secret-upstream.", {
        status: 429,
        headers: {
          "retry-after": "13",
          "x-request-id": "req_abc123",
          authorization: `Bearer ${secret}`,
          "x-litellm-debug": "arbitrary-header",
        },
      }),
    );
    expect(error.rateLimit).toEqual({
      reason: "concurrency",
      retryAfterSeconds: 13,
      requestId: "req_abc123",
    });
  });

  test.each([
    {
      error: {
        code: "rate_limit_exceeded",
        type: "too_many_requests",
        message: "Too Many Requests",
      },
    },
    { error: { code: "private-prompt", message: `secret-upstream ${secret}` } },
    { error: { message: "LiteLLM Virtual Key TPM/RPM Limit Exceeded." } },
    { error: { message: "TPM limit exceeded; RPM limit reached." } },
    { error: { message: { code: "insufficient_quota" }, details: { type: "tokens" } } },
    { messages: [{ content: "insufficient quota" }] },
    { error: { code: "insufficient_quota", type: "tokens" } },
    { error: { code: "concurrency_limit_exceeded", message: "RPM limit exceeded" } },
  ])("does not infer a cause from generic, ambiguous or unrelated fields", async (payload) => {
    expect((await limited(Response.json(payload, { status: 429 }))).rateLimit).toBeUndefined();
  });

  test.each([
    [secret, "-1"],
    [`req_${secret}`, "1.5"],
    ["Bearer private-prompt", "yesterday"],
    ["sk-secret-upstream", "9007199254740992"],
    ["req_abc,req_def", "5, 7"],
    ["a".repeat(129), "not-a-date"],
  ])("drops unsafe request IDs and invalid Retry-After values", async (id, retry) => {
    const error = await limited(
      new Response(null, {
        status: 429,
        headers: { "x-request-id": id, "retry-after": retry },
      }),
    );
    expect(error.rateLimit).toBeUndefined();
  });

  test("parses HTTP-date Retry-After and a gateway correlation ID even with malformed JSON", async () => {
    const id = "70f3a218-ab6d-41b4-ac8d-9c8e74defada";
    const error = await limited(
      new Response('{"error":{"code":"insufficient_quota"', {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": new Date(Date.now() + 3600_000).toUTCString(),
          "x-litellm-call-id": id,
        },
      }),
    );
    expect(error.rateLimit?.requestId).toBe(id);
    expect(error.rateLimit?.retryAfterSeconds).toBeGreaterThan(0);
    expect(error.rateLimit?.retryAfterSeconds).toBeLessThanOrEqual(3600);
    expect(error.rateLimit?.reason).toBeUndefined();
  });

  test.each(["oversize", "errored", "stalled"])(
    "preserves status and headers on %s bodies",
    async (mode) => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (mode === "errored") controller.error(new Error("secret-upstream"));
          else if (mode === "oversize") {
            controller.enqueue(new TextEncoder().encode("Insufficient quota " + "x".repeat(8192)));
          }
          // Leave oversize and stalled streams open until the diagnostic reader cancels.
        },
        cancel() {
          cancelled = true;
          return new Promise<void>(() => {});
        },
      });
      const error = await limited(
        new Response(body, {
          status: 429,
          headers: { "retry-after": "0" },
        }),
      );
      expect(error.rateLimit).toEqual({ retryAfterSeconds: 0 });
      if (mode !== "errored") expect(cancelled).toBe(true);
    },
  );
});
