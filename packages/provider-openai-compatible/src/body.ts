import { ProviderReplyError } from "./errors.js";

// Count actual delivered bytes (after any HTTP decompression), not characters or events.
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** One reader for the entire completion, including whitespace, comments and private fields. */
export async function* completionText(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<string, void> {
  if (!response.body) throw ProviderReplyError.invalid("missing_body", response.status);
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let remaining = MAX_RESPONSE_BYTES;
    const length = response.headers.get("content-length");
    if (length !== null && /^\d+$/.test(length) && Number(length) > remaining)
      throw ProviderReplyError.invalid("advertised_byte_limit", response.status);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (!part.done) {
        if (part.value.byteLength > remaining)
          throw ProviderReplyError.invalid("response_byte_limit", response.status);
        remaining -= part.value.byteLength;
      }
      let text: string;
      try {
        text = part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
      } catch {
        throw ProviderReplyError.invalid("invalid_utf8", response.status);
      }
      if (text) yield text;
      if (part.done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    // Do not wait for a stuck upstream cancel. [DONE] can precede socket close.
    cancel();
    reader.releaseLock();
  }
}
