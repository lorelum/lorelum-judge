import { expect, test } from "bun:test";
import {
  createOpenAiCompatibleModel,
  ProviderTransportError,
} from "@lorelum/provider-openai-compatible";
import { invalidResponseMessage, reviewFailureMessage } from "../src/model-failure.js";
import { ReviewActivity } from "../src/review-activity.js";
import type { ReviewTrace } from "../src/review-trace.js";

const secret = "private-upstream-payload";
const sse = (body: string | Uint8Array<ArrayBuffer>) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });
const frame = (object: unknown) => `data: ${JSON.stringify(object)}\n\n`;
const choice = (fields: unknown) => frame({ choices: [fields] });
const finish = choice({ delta: {}, finish_reason: "stop" });
const cases: [string, () => Response, string][] = [
  ["missing_body", () => new Response(null), "没有正文"],
  [
    "advertised_byte_limit",
    () => new Response("unused", { headers: { "content-length": String(4 * 1024 * 1024 + 1) } }),
    "4 MiB",
  ],
  ["invalid_utf8", () => sse(Uint8Array.of(0xe2, 0x82)), "UTF-8"],
  ["invalid_json", () => new Response(secret), "无法解析为 JSON"],
  ["non_object", () => Response.json([secret]), "不是对象"],
  ["no_choices", () => Response.json({ choices: [] }), "没有候选回复"],
  ["invalid_choice", () => Response.json({ choices: [secret] }), "不是对象"],
  [
    "no_text_content",
    () => Response.json({ choices: [{ message: { reasoning: secret } }] }),
    "没有文本字段",
  ],
  ["invalid_json_event", () => sse(`data: ${secret}\n\n`), "无法解析的 JSON 事件"],
  ["unfinished_choice", () => sse("data: [DONE]\n\n"), "没有标记回复已完成"],
  ["invalid_stream", () => sse(frame([secret])), "事件流的结构"],
  ["missing_stream_choices", () => sse(frame({ choices: secret })), "缺少候选回复数组"],
  [
    "mismatched_chunk",
    () => sse(frame({ id: "a", choices: [] }) + frame({ id: secret, choices: [] })),
    "标识或模型不一致",
  ],
  ["multiple_stream_choices", () => sse(frame({ choices: [{}, {}] })), "多个候选回复"],
  ["invalid_stream_choice", () => sse(choice(secret)), "候选回复不是对象"],
  ["unexpected_choice_index", () => sse(choice({ index: 1 })), "索引不是预期的 0"],
  [
    "choice_after_finish",
    () => sse(finish + choice({ delta: { content: secret } })),
    "结束后又发送",
  ],
  ["invalid_finish_reason", () => sse(choice({ finish_reason: 42 })), "finish_reason"],
  ["invalid_delta", () => sse(choice({ delta: secret })), "增量对象"],
  ["invalid_delta_content", () => sse(choice({ delta: { content: [secret] } })), "增量文本"],
];

async function diagnosed(fetchResponse: () => Response) {
  const model = createOpenAiCompatibleModel({
    endpoint: "https://example.test/v1",
    stream: true,
    fetch: Object.assign(async () => fetchResponse(), { preconnect: fetch.preconnect }),
  });
  const checkpoints: ReviewTrace[] = [];
  const activity = new ReviewActivity(
    "formal",
    1,
    () => {},
    (safe) => checkpoints.push(safe),
  );
  const failure: unknown = await activity
    .generate(
      "formal",
      { id: 1, kind: "model", label: "formal", startedAt: 1, status: "running" },
      model,
      {
        config: { model: "demo" },
        messages: [{ role: "user", content: "approved" }],
        runId: "diagnostic",
        stepIndex: 0,
        tools: [],
        signal: new AbortController().signal,
      },
    )
    .catch((error: unknown) => error);
  return { call: checkpoints.at(-1)?.calls[0], message: reviewFailureMessage(failure) };
}

test.each(cases)(
  "persists and explains %s without copying the rejected payload",
  async (reason, response, text) => {
    const result = await diagnosed(response);
    expect(result.call).toMatchObject({ failureCode: "invalid_response", reason, httpStatus: 200 });
    expect(result.message).toContain(text);
    expect(invalidResponseMessage(200, result.call?.reason)).toEqual(result.message);
    expect(JSON.stringify(result)).not.toContain(secret);
  },
);

test("pre-header network cause, mid-body reset and SSE EOF remain distinct without exposing socket details", async () => {
  const dns = await diagnosed(() => {
    throw new Error(secret, { cause: Object.assign(new Error(secret), { code: "ENOTFOUND" }) });
  });
  expect(dns.call).toMatchObject({ failureCode: "network_error", reason: "ENOTFOUND" });
  expect(dns.call?.httpStatus).toBeUndefined();
  expect(dns.message).toContain("域名解析失败");

  const reset = await diagnosed(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(Object.assign(new Error(secret), { code: "ECONNRESET" }));
          },
        }),
      ),
  );
  expect(reset.call).toMatchObject({
    failureCode: "network_error",
    reason: "ECONNRESET",
    httpStatus: 200,
  });
  expect(reset.message).toContain("连接被重置");

  const eof = await diagnosed(() => sse(": keep-alive\n\n"));
  expect(eof.call).toMatchObject({
    failureCode: "network_error",
    reason: "premature_eof",
    httpStatus: 200,
  });
  expect(eof.message).toContain("[DONE]");

  const unknown = await diagnosed(() => {
    throw Object.assign(new Error(secret), { code: secret });
  });
  expect(unknown.call).toMatchObject({
    failureCode: "network_error",
    reason: "endpoint_unreachable",
  });
  expect(JSON.stringify([dns, reset, eof, unknown])).not.toContain(secret);
});

test("legacy failures without a reason stay unknown; arbitrary exception messages are never printed", () => {
  for (const reason of [undefined, secret, "__proto__", "constructor"]) {
    expect(invalidResponseMessage(200, reason)).toContain("没有记录更具体的原因");
  }
  for (const code of ["invalid_response", "network_error", "timeout"] as const) {
    expect(reviewFailureMessage(new ProviderTransportError(code, secret))).not.toContain(secret);
  }
});
