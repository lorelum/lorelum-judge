import { describe, expect, test } from "bun:test";
import type { ModelRequest } from "@lorelum/judge-runtime";
import { createOpenAiCompatibleModel } from "../src/index.js";

const request: ModelRequest = {
  config: { model: "demo" },
  runId: "stream-test",
  stepIndex: 0,
  tools: [],
  messages: [{ role: "user", content: "approved input" }],
  signal: new AbortController().signal,
};

function transport(body: string | ReadableStream<Uint8Array>, timeoutMs?: number, length?: number) {
  const sent: RequestInit[] = [];
  const provider = createOpenAiCompatibleModel({
    endpoint: "https://local.test/v1",
    stream: true,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    fetch: Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (!init) throw new Error("missing request");
        sent.push(init);
        return new Response(body, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            ...(length === undefined ? {} : { "content-length": String(length) }),
          },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  return { sent, provider };
}

const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
const finish = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n';
const done = "data: [DONE]\n\n";

describe("opt-in Chat Completions SSE", () => {
  test("decodes fragmented UTF-8, event framing, text deltas and whitelisted metadata", async () => {
    const bytes = new TextEncoder().encode(
      ": keep-alive\r\n\r\n" +
        'id: ignored\rdata: {"id":"r1","model":"demo-v2",\r' +
        'data: "choices":[{"delta":{"role":"assistant","reasoning_content":"private"}}]}\r\r' +
        'data: {"choices":[{"index":0,"delta":{"content":"你"},"finish_reason":null}]}\r\n\r\n' +
        'data: {"choices":[{"delta":{"content":"🙂","reasoning":"hidden"},"finish_reason":"length"}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":-1,"total_tokens":4,"extra":"private"}}\n\n' +
        done,
    );
    let offset = 0;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset < bytes.length) controller.enqueue(bytes.subarray(offset, ++offset));
        // Deliberately leave the connection open after [DONE].
      },
      cancel() {
        closed = true;
      },
    });
    const { sent, provider } = transport(stream);
    expect(await provider.generate(request)).toEqual({
      kind: "message",
      content: "你🙂",
      metadata: {
        provider: "openai-compatible",
        responseId: "r1",
        model: "demo-v2",
        status: "200",
        finishReason: "length",
        usage: { promptTokens: 2, totalTokens: 4 },
      },
    });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(String(sent[0]?.body))).toEqual({
      model: "demo",
      messages: request.messages,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(closed).toBe(true);
  });

  test.each([
    ["EOF after partial text", partial, "network_error"],
    ["EOF after finish but before DONE", partial + finish, "network_error"],
    ["unfinished terminal frame", partial + finish + "data: [DONE]\n", "network_error"],
    ["DONE without a finished choice", partial + done, "invalid_response"],
    ["malformed JSON", partial + "data: {private\n\n" + done, "invalid_response"],
    ["explicit error", partial + 'data: {"error":"private"}\n\n' + done, "upstream_error"],
    ["SSE error", partial + finish + "event: error\ndata: [DONE]\n\n", "upstream_error"],
    ["late text", partial + finish + partial + done, "invalid_response"],
    [
      "no public text",
      'data: {"choices":[{"delta":{"reasoning":"private"}}]}\n\n' + finish + done,
      "empty_response",
    ],
  ])("rejects %s without partial output, raw errors or retries", async (_label, wire, code) => {
    const { sent, provider } = transport(wire);
    const result: unknown = await provider.generate(request).catch((error: unknown) => error);
    expect(result).toMatchObject({ code });
    expect(String(result)).not.toMatch(/private|partial/);
    expect(sent).toHaveLength(1);
  });

  test.each([
    'event: error\ndata: {"type":"rate_limit_exceeded","message":"TPM limit exceeded: private","request_id":"req_abc123"}\n\n',
    'data: {"error":{"code":"rate_limit_exceeded","type":"tokens"},"request_id":"req_abc123","reasoning":"private"}\n\n',
  ])("extracts bounded evidence from terminal error events after partial output", async (event) => {
    const { sent, provider } = transport(partial + finish + event + done);
    const error = await provider.generate(request).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "upstream_error",
      httpStatus: 200,
      upstreamCode: "rate_limit_exceeded",
      reason: "tokens",
      requestId: "req_abc123",
    });
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toMatch(
      /partial|private|TPM limit exceeded/,
    );
    expect(sent).toHaveLength(1);
  });

  test("socket failure after a valid chunk is a safe network error", async () => {
    let emitted = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (emitted) controller.error(new Error("private upstream details"));
          else controller.enqueue(new TextEncoder().encode(partial));
          emitted = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { sent, provider } = transport(stream);
    const result: unknown = await provider.generate(request).catch((error: unknown) => error);
    expect(result).toMatchObject({ code: "network_error", httpStatus: 200 });
    expect(String(result)).not.toMatch(/private|partial/);
    expect(sent).toHaveLength(1);
  });

  test.each([0, 1])(
    "counts wire bytes across comments, deltas and the terminal marker (overflow=%i)",
    async (overflow) => {
      const limit = 4 * 1024 * 1024;
      const encode = new TextEncoder();
      const head = encode.encode('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
      const tail = encode.encode(finish + done);
      const comment = new Uint8Array(limit + overflow - head.length - tail.length).fill(32);
      comment[0] = 58;
      comment[comment.length - 1] = 10;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const bytes of [head, comment, tail]) controller.enqueue(bytes);
        },
        cancel() {
          cancelled = true;
        },
      });
      const result = transport(body, undefined, 1).provider.generate(request);
      if (overflow)
        await expect(result).rejects.toMatchObject({
          code: "invalid_response",
          reason: "response_byte_limit",
          httpStatus: 200,
        });
      else await expect(result).resolves.toMatchObject({ kind: "message", content: "好" });
      expect(cancelled).toBe(true);
      expect(body.locked).toBe(false);
    },
  );

  test("rejects an oversized advertised SSE body without pulling even one event", async () => {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { provider } = transport(body, undefined, 4 * 1024 * 1024 + 1);
    await expect(provider.generate(request)).rejects.toMatchObject({
      code: "invalid_response",
      reason: "advertised_byte_limit",
      httpStatus: 200,
    });
    expect(pulls).toBe(0);
    expect(cancelled).toBe(true);
  });

  test("invalid UTF-8 is a decoding failure, not a socket failure", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(partial));
        controller.enqueue(Uint8Array.of(0xff));
        controller.close();
      },
    });
    await expect(transport(body).provider.generate(request)).rejects.toMatchObject({
      code: "invalid_response",
      reason: "invalid_utf8",
      httpStatus: 200,
    });
  });

  test.each(["cancelled", "timeout"])("%s stops a partially read body", async (code) => {
    const controller = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(body) {
          body.enqueue(new TextEncoder().encode(partial));
        },
        pull() {
          // With no read-ahead, pull first runs after the initial text chunk is consumed.
          if (code === "cancelled") controller.abort();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { sent, provider } = transport(stream, code === "timeout" ? 50 : undefined);
    const pending = provider.generate({ ...request, signal: controller.signal });
    await expect(pending).rejects.toMatchObject({ code });
    expect(cancelled).toBe(true);
    expect(sent).toHaveLength(1);
  });
});
