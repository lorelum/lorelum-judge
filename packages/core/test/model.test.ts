import { describe, expect, test } from "bun:test";
import {
  callOpenAiModel,
  ModelClientError,
  type ModelStreamHeartbeat,
  normalizeModelEndpoint,
} from "../src/index.js";

function streamOf(frames: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(typeof frame === "string" ? encoder.encode(frame) : frame);
      }
      controller.close();
    },
  });
}

function asFetch(
  fn: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return fn(href, init);
    },
    { preconnect: fetch.preconnect },
  );
}

describe("normalizeModelEndpoint", () => {
  test("去掉末尾斜杠并保留路径前缀", () => {
    expect(normalizeModelEndpoint("https://api.example.com/v1///")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeModelEndpoint("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1");
  });

  test("拒绝内嵌凭据、查询参数、锚点和非 HTTP 协议", () => {
    expect(() => normalizeModelEndpoint("https://user:secret@api.example.com/v1")).toThrow(
      ModelClientError,
    );
    expect(() => normalizeModelEndpoint("https://api.example.com/v1?key=123")).toThrow(
      ModelClientError,
    );
    expect(() => normalizeModelEndpoint("ftp://api.example.com/v1")).toThrow(ModelClientError);
    expect(() => normalizeModelEndpoint("   ")).toThrow(ModelClientError);
  });
});

describe("callOpenAiModel", () => {
  test("解码分片 UTF-8 SSE 流，在思考静默期上报心跳且绝不泄露私有思考原文", async () => {
    const heartbeats: ModelStreamHeartbeat[] = [];
    // 故意把中文字符 "好" 的 3 字节 UTF-8 拆在两个 TCP 分片里测试解码稳定性
    const goodBytes = new TextEncoder().encode("好");
    const part1 = Buffer.concat([
      Buffer.from('data: {"choices":[{"delta":{"content":"你'),
      goodBytes.subarray(0, 2),
    ]);
    const part2 = Buffer.concat([goodBytes.subarray(2), Buffer.from('"}}]}\n\n')]);

    const body = streamOf([
      ": keep-alive\n\n",
      'data: {"choices":[{"delta":{"reasoning_content":"绝密内部思考过程"}}]}\n\n',
      part1,
      part2,
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}\n\n',
      "data: [DONE]\n\n",
    ]);

    let capturedBody: Record<string, unknown> | undefined;
    const result = await callOpenAiModel({
      endpoint: "https://llm.example.test/v1/",
      model: "deepseek-v4.1-flash",
      apiKey: "sk-secret-key",
      messages: [{ role: "user", content: "hi" }],
      onHeartbeat: (hb) => heartbeats.push(hb),
      fetch: asFetch((url, init) => {
        expect(url).toBe("https://llm.example.test/v1/chat/completions");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-secret-key");
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "x-request-id": "req-sse-001",
          },
        });
      }),
    });

    expect(capturedBody?.thinking).toBeUndefined();
    expect(result.content).toBe("你好");
    expect(result.format).toBe("SSE");
    expect(result.finishReason).toBe("stop");
    expect(result.requestId).toBe("req-sse-001");
    expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 4, totalTokens: 16 });
    expect(heartbeats.some((h) => h.kind === "headers" && h.httpStatus === 200)).toBe(true);
    expect(heartbeats.some((h) => h.kind === "sse_event" && h.publicTextChars === 0)).toBe(true);
    expect(heartbeats.at(-1)?.publicTextChars).toBe(2);
    expect(JSON.stringify(heartbeats)).not.toContain("绝密内部思考过程");
    expect(JSON.stringify(heartbeats)).not.toContain("sk-secret-key");
  });

  test("thinkingMode=disabled 独立透传 thinking 参数，并兼容整段 JSON 响应且不重发", async () => {
    let calls = 0;
    let sentThinking: unknown;
    const result = await callOpenAiModel({
      endpoint: "https://llm.example.test/v1",
      model: "any-model",
      thinkingMode: "disabled",
      messages: [{ role: "user", content: "ping" }],
      fetch: asFetch((_url, init) => {
        calls++;
        sentThinking = (JSON.parse(String(init?.body)) as Record<string, unknown>).thinking;
        // 某些兼容网关挂着 text/event-stream 响应头却直接返回整段 JSON
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    });

    expect(calls).toBe(1);
    expect(sentThinking).toEqual({ type: "disabled" });
    expect(result.format).toBe("JSON");
    expect(result.content).toBe("pong");
  });

  test("遇到 HTTP 429 保留 Retry-After 与 requestId 且绝不自动重试，过滤含密钥的 requestId", async () => {
    let calls = 0;
    await expect(
      callOpenAiModel({
        endpoint: "https://llm.example.test/v1",
        model: "m",
        apiKey: "sk-my-secret",
        messages: [{ role: "user", content: "hi" }],
        fetch: asFetch(() => {
          calls++;
          return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
            status: 429,
            headers: {
              "retry-after": "120",
              "x-request-id": "req-with-sk-my-secret",
            },
          });
        }),
      }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      httpStatus: 429,
      retryAfterSeconds: 120,
      upstreamCode: "rate_limit_exceeded",
      requestId: undefined,
    });
    expect(calls).toBe(1);
  });

  test("识别 HTTP 200 SSE 响应体里的 rate_limit_error 上游错误", async () => {
    const body = streamOf([
      'data: {"error":{"code":"rate_limit_error","message":"并发请求数已达上限"},"request_id":"req-200-rl"}\n\n',
    ]);
    await expect(
      callOpenAiModel({
        endpoint: "https://llm.example.test/v1",
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        fetch: asFetch(
          () =>
            new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ),
      }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      httpStatus: 200,
      upstreamCode: "rate_limit_error",
      requestId: "req-200-rl",
    });
  });

  test("SSE 流在中途断流（缺少 finish_reason 或 [DONE]）时必须报 stream_broken，绝不返回半截正文", async () => {
    const body = streamOf(['data: {"choices":[{"delta":{"content":"半截正文"}}]}\n\n']);
    await expect(
      callOpenAiModel({
        endpoint: "https://llm.example.test/v1",
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        fetch: asFetch(
          () =>
            new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
        ),
      }),
    ).rejects.toMatchObject({
      code: "stream_broken",
      stage: "stream",
    });
  });

  test("HTTP 401 分类为 auth_failed，并区分超时与手动取消", async () => {
    await expect(
      callOpenAiModel({
        endpoint: "https://llm.example.test/v1",
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        fetch: asFetch(() => new Response("Unauthorized", { status: 401 })),
      }),
    ).rejects.toMatchObject({ code: "auth_failed", httpStatus: 401 });

    // 超时
    await expect(
      callOpenAiModel({
        endpoint: "https://llm.example.test/v1",
        model: "m",
        timeoutMs: 30,
        messages: [{ role: "user", content: "hi" }],
        fetch: asFetch(
          (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        ),
      }),
    ).rejects.toMatchObject({ code: "timeout" });

    // 手动取消
    const ac = new AbortController();
    ac.abort();
    await expect(
      callOpenAiModel({
        endpoint: "https://llm.example.test/v1",
        model: "m",
        signal: ac.signal,
        messages: [{ role: "user", content: "hi" }],
        fetch: asFetch(() => new Response("ok")),
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
  });
});
