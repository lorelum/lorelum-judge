/**
 * 极简 SSE（Server-Sent Events）帧解码器。
 * - 支持任意分片的 UTF-8 文本流与 \r\n / \n 换行；
 * - 遇到注释保活帧（如 ": keep-alive"）不抛错、也不伪造事件；
 * - 只在遇到空行结束符时才派发完整事件，未封口的半截帧绝不静默当成功。
 */

export interface SseEvent {
  readonly event: string;
  readonly data: string;
}

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface ReadTextStreamOptions {
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
  readonly onChunk?: (bytesInChunk: number) => void;
}

/**
 * 将 Response.body 的二进制流按严格 UTF-8 逐片解码为字符串，同时统计接收字节数并守住体积上限。
 */
export async function* readUtf8Stream(
  body: ReadableStream<Uint8Array>,
  options: ReadTextStreamOptions = {},
): AsyncGenerator<string, void> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = body.getReader();
  let totalBytes = 0;
  let finished = false;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (options.signal?.aborted) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    options.signal.throwIfAborted();
  }
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const { done, value } = await reader.read();
      options.signal?.throwIfAborted();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new RangeError(`SSE/HTTP 响应体超过安全上限（${maxBytes} 字节）`);
      }
      options.onChunk?.(value.byteLength);
      const text = decoder.decode(value, { stream: true });
      if (text.length > 0) yield text;
    }
    const tail = decoder.decode();
    if (tail.length > 0) yield tail;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/**
 * 从字符串分片流中解码完整的 SSE 事件帧。
 */
export async function* decodeSseEvents(
  firstChunk: string,
  rest: AsyncIterator<string>,
): AsyncGenerator<SseEvent, void> {
  let buffer = "";
  let afterCR = false;
  let eventName = "";
  const dataLines: string[] = [];
  let text = firstChunk;

  const newline = /[\r\n]/g;

  for (;;) {
    let start: number = afterCR && text.startsWith("\n") ? 1 : 0;
    afterCR = false;
    newline.lastIndex = start;

    for (let match = newline.exec(text); match; match = newline.exec(text)) {
      const line = buffer + text.slice(start, match.index);
      buffer = "";
      start = match.index + 1;

      if (match[0] === "\r") {
        if (text[start] === "\n") start++;
        else afterCR = start === text.length;
      }
      newline.lastIndex = start;

      // 空行代表一条完整 SSE 帧结束
      if (line === "") {
        if (dataLines.length > 0 || eventName === "error") {
          yield { event: eventName, data: dataLines.join("\n") };
        }
        dataLines.length = 0;
        eventName = "";
        continue;
      }

      // 以冒号开头的是 SSE 注释（常用于网关保活 ": keep-alive"），合法忽略
      if (line.startsWith(":")) continue;

      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      if (field !== "event" && field !== "data") continue;
      const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
      if (field === "event") eventName = value;
      else dataLines.push(value);
    }

    buffer += text.slice(start);
    const next = await rest.next();
    if (next.done) return;
    text = next.value;
  }
}
