import { expect } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export function blob(text: string | Uint8Array) {
  const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text);
  return {
    sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
    size: bytes.length,
    encoding: "base64",
    content: bytes.toString("base64"),
  };
}

export function http(
  routes: Record<string, unknown>,
  observed: string[] = [],
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    expect(url.origin).toBe("https://api.github.com");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    const key = url.pathname + url.search;
    observed.push(key);
    const row = routes[key];
    return new Response(JSON.stringify(row ?? { message: "Not found" }), {
      status: row === undefined ? 404 : 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
}
