import { expect, test } from "bun:test";
import { createConfiguredModel } from "../src/model.js";
import { SessionRouter } from "../src/session.js";
import { projectWorkspaceState } from "../src/workspace-projection.js";
import { call, required, selectedModel, sources, success, task } from "./session-fixtures.js";

const endpoint = "https://model.example.invalid/v1";
const limit = 4 * 1024 * 1024;
const envelope = new TextEncoder().encode(
  JSON.stringify({ choices: [{ message: { content: "好" } }] }),
);

async function withFetch(
  transport: (...args: Parameters<typeof fetch>) => Promise<Response>,
  run: () => Promise<void>,
) {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(transport, { preconnect: original.preconnect });
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

function generate(signal = new AbortController().signal) {
  const { model } = createConfiguredModel({ endpoint, config: { model: "fixture" } });
  return model.generate({
    runId: "test",
    stepIndex: 0,
    signal,
    tools: [],
    messages: [{ role: "user", content: "hello" }],
  });
}

test("padded model credentials are sent canonically and both forms remain protected", async () => {
  const key = "fixture-wire-key";
  const raw = `\t ${key} \t`;
  const session = new SessionRouter();
  let calls = 0;
  await withFetch(
    async (_, init) => {
      calls++;
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
      return Response.json({ choices: [{ message: { content: `echo:${raw}/${key}` } }] });
    },
    async () => {
      const selected = await call(session, "model.configure", {
        endpoint,
        model: "demo",
        apiKey: raw,
      });
      const { selectionId } = selectedModel(success(selected));
      for (const content of [raw, key]) {
        const rejected = await call(session, "chat.send", {
          selectionId,
          messages: [{ role: "user", content }],
        });
        expect(rejected.error?.message).toBe("Credential disclosure refused");
        expect(JSON.stringify(rejected)).not.toContain(key);
      }
      const reply = await call(session, "chat.send", {
        selectionId,
        messages: [{ role: "user", content: "hello" }],
      });
      expect(reply.state.chatTurns.at(-1)?.reply).toBe("echo:[redacted]/[redacted]");
      expect(JSON.stringify(reply)).not.toContain(key);
      expect(calls).toBe(1);
      const rotated = await call(session, "model.configure", {
        endpoint,
        model: "next",
        apiKey: "",
      });
      expect(rotated.ok).toBe(true);
      const refused = await call(session, "model.configure", {
        endpoint: `${endpoint}/${key}`,
        model: "next",
        apiKey: "",
      });
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).not.toContain(key);
    },
  );
});

test("rejects unsafe bearer credentials and canonical conflicts without replacing a valid model", async () => {
  const session = new SessionRouter();
  const valid = await call(session, "model.configure", {
    endpoint,
    model: "demo",
    apiKey: "valid\\opaque%21~",
  });
  expect(valid.ok).toBe(true);
  for (const apiKey of [" \t", "demo-key\r\n", "a\tb", "a b", "x\u0000y", "ñ"]) {
    const rejected = await call(session, "model.configure", { endpoint, model: "demo", apiKey });
    expect(rejected.ok).toBe(false);
    expect(rejected.state.model?.selectionId).toBe(valid.state.model?.selectionId);
  }
  const key = "proposed-key";
  const collision = await call(session, "model.configure", {
    endpoint,
    model: key,
    apiKey: ` ${key} `,
  });
  expect(collision.ok).toBe(false);
  expect(JSON.stringify(collision)).not.toContain(key);
});

test("a credential named planningSessionIdentity leaves first-preview identity usable", async () => {
  const session = new SessionRouter();
  try {
    success(
      await call(session, "model.configure", {
        endpoint,
        model: "demo",
        apiKey: "planningSessionIdentity",
      }),
    );
    const created = success(
      await call(session, "planning.create", {
        id: "plan",
        inputs: { task, sources },
      }),
    );
    const preview = success(
      await call(session, "planning.preview", {
        identity: required(created.planningSessionIdentity, "planning identity"),
      }),
    );
    expect(preview.disclosure?.request.task.id).toBe(task.id);
  } finally {
    await session.close();
  }
});

test("opaque JSON masks both keys and values without changing the typed envelope or its source", async () => {
  const session = new SessionRouter();
  try {
    const secret = "planningSessionIdentity";
    const source = session.snapshot();
    const definition = { nested: [{ [secret]: `before ${secret} after` }] };
    source.execution.verification = {
      checks: [],
      review: { input: { definition, method: { kind: "program", checker: { id: "example" } } } },
    };
    const projected = projectWorkspaceState(source, new Set([secret]));
    expect(projected.planningSessionIdentity).toBeNull();
    expect(projected.execution.verification?.review.input.definition).toEqual({
      nested: [{ "[redacted]": "before [redacted] after" }],
    });
    expect(definition.nested[0]).toEqual({ [secret]: `before ${secret} after` });
  } finally {
    await session.close();
  }
});

test("PR planning rejects a protected path before any authenticated or anonymous lookup", async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls++;
      return new Response(null, { status: 404 });
    },
    async () => {
      const key = "fixture-private-model-key";
      const token = "fixture-github-key";
      for (const githubToken of [undefined, ` ${token} `]) {
        const session = new SessionRouter({
          configuredModel: { endpoint, apiKey: `${key} `, config: { model: "demo" } },
          ...(githubToken ? { githubToken } : {}),
        });
        for (const path of githubToken ? [key, token] : [key]) {
          const result = await call(session, "planning.fromPullRequest", {
            id: "test",
            url: `https://github.com/org/${path}/pull/1`,
            text: "Review the change",
          });
          expect(result.error?.message).toBe("Credential disclosure refused");
          expect(JSON.stringify(result)).not.toContain(path);
        }
      }
      expect(calls).toBe(0);
    },
  );
});

test("valid UTF-8 JSON at the exact response byte limit is accepted", async () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(envelope);
      controller.enqueue(new Uint8Array(limit - envelope.length).fill(32));
      controller.close();
    },
  });
  await withFetch(
    async () => new Response(source, { headers: { "content-length": String(limit) } }),
    async () => {
      expect(await generate()).toMatchObject({ kind: "message", content: "好" });
      expect(source.locked).toBe(false);
    },
  );
});

test("chunked responses stop at the byte limit even if Content-Length understates the body", async () => {
  for (const length of [undefined, "1"]) {
    let cancelled = false;
    let pulls = 0;
    const chunks = [envelope, new Uint8Array(limit - envelope.length).fill(32), Uint8Array.of(32)];
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks[pulls++];
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    await withFetch(
      async () => new Response(source, { headers: length ? { "content-length": length } : {} }),
      async () => {
        await expect(generate()).rejects.toMatchObject({
          code: "invalid_response",
          httpStatus: 200,
        });
        expect(cancelled).toBe(true);
        expect(source.locked).toBe(false);
        expect(pulls).toBe(3);
      },
    );
  }
});

test("an oversized advertised response is cancelled without waiting for its body", async () => {
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  await withFetch(
    async () => new Response(source, { headers: { "content-length": String(limit + 1) } }),
    async () => {
      await expect(generate()).rejects.toMatchObject({ code: "invalid_response", httpStatus: 200 });
      expect(cancelled).toBe(true);
      expect(source.locked).toBe(false);
    },
  );
});

test("abort cancels a pending body read; a broken stream returns no partial or raw error", async () => {
  for (const abort of [true, false]) {
    const started = Promise.withResolvers<void>();
    const stop = new AbortController();
    const privateReason = "private-upstream-diagnostic";
    let cancelled = false;
    let reads = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (reads++ === 0) controller.enqueue(envelope);
          else {
            started.resolve();
            if (!abort) controller.error(new Error(privateReason));
          }
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    await withFetch(
      async () => new Response(source),
      async () => {
        const result = generate(stop.signal).catch((error: unknown) => error);
        await started.promise;
        if (abort) stop.abort(privateReason);
        const failure = await result;
        if (abort) expect(failure).toMatchObject({ code: "cancelled" });
        else expect(failure).toMatchObject({ code: "network_error", reason: "body_read_failed" });
        expect(String(failure)).not.toContain(privateReason);
        expect(cancelled).toBe(abort);
        expect(source.locked).toBe(false);
      },
    );
  }
});
