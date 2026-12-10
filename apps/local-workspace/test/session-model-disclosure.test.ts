import { expect, test } from "bun:test";
import { SessionRouter } from "../src/session.js";
import type { ActionResult } from "../src/workspace-contract.js";
import {
  approvalFor,
  call,
  connectionTestMessages,
  createPlan,
  offline,
  planRef,
  required,
  selectedModel,
  sources,
  success,
  task,
} from "./session-fixtures.js";

test("a changed model invalidates a pending disclosure and an approved plan", async () => {
  const session = new SessionRouter();
  const state = await createPlan(session);
  await call(session, "planning.confirm", {
    identity: state.plan!.identity,
    revision: state.plan!.revision,
  });
  const preview = await call(session, "planning.preview", {
    ...planRef(state.plan!),
    instructions: "adjust",
  });
  const old = preview.state.disclosure!.identity;
  const changed = await call(session, "model.offline", { ...offline, replacement: "different" });
  expect(changed.state.plan?.eligible).toBe(false);
  expect(changed.state.disclosure).toBeNull();
  expect((await call(session, "planning.authorize", approvalFor(old))).ok).toBe(false);
});

test("does not accept functions, restore capabilities, or expose host secrets", async () => {
  const secret = "a-private-api-key";
  const session = new SessionRouter({
    configuredModel: {
      endpoint: "https://example.com/v1",
      apiKey: secret,
      config: { model: "example" },
    },
  });
  const selected = await call(session, "model.configured", {});
  expect(selected.ok).toBe(true);
  expect(selected.state.model?.mode).toBe("configured");
  const invalid = await session.dispatch("planning.create", {
    id: "plan",
    inputs: { task, sources },
    callback: () => {},
  });
  expect(invalid.ok).toBe(false);
  expect(JSON.stringify(selected)).not.toContain(secret);
  expect(JSON.stringify(invalid)).not.toContain(secret);
  expect(
    (await call(session, "execution.authorize", { identity: "fake", decisionRef: "user" })).ok,
  ).toBe(false);
  expect((await call(session, "execution.run", { identity: "fake" })).ok).toBe(false);
});

test("page configuration selects a real provider only after disclosure authorization", async () => {
  const requests: { authorization: string | null; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      });
      return Response.json({ choices: [{ message: { content: "Provider response" } }] });
    },
  });
  try {
    const session = new SessionRouter();
    const events: unknown[] = [];
    session.subscribe((event) => events.push(event));
    const endpoint = `http://127.0.0.1:${server.port}/v1`;
    const secret = "page-config-private-key";
    const selected = await call(session, "model.configure", {
      endpoint,
      model: "first",
      apiKey: secret,
    });
    expect(selected.ok).toBe(true);
    expect(selected.state.model?.mode).toBe("configured");
    expect(requests).toHaveLength(0);
    const messages = connectionTestMessages;
    const preview = await call(session, "chat.preview", { messages });
    expect(preview.state.chatDisclosure?.recipient).toContain("127.0.0.1");
    const approval = approvalFor(preview.state.chatDisclosure!.identity);
    expect((await call(session, "chat.generate", approval)).ok).toBe(false);
    expect(requests).toHaveLength(0);
    await call(session, "chat.authorize", approval);
    const reply = await call(session, "chat.generate", approval);
    expect(reply.state.chat.status).toBe("completed");
    expect(reply.state.chatTurns).toEqual([]);
    expect(requests).toEqual([
      {
        authorization: `Bearer ${secret}`,
        body: { model: "first", messages, stream: false },
      },
    ]);
    expect(JSON.stringify([selected, preview, reply, events])).not.toContain(secret);

    expect(
      (await call(session, "model.configure", { endpoint, model: "second", apiKey: "" })).ok,
    ).toBe(true);
    const next = await call(session, "chat.preview", { messages });
    const nextApproval = approvalFor(next.state.chatDisclosure!.identity);
    await call(session, "chat.authorize", nextApproval);
    const noKey = await call(session, "chat.generate", nextApproval);
    expect(noKey.ok).toBe(true);
    expect(requests[1]?.authorization).toBeNull();
    expect(requests[1]?.body).toEqual({ model: "second", messages, stream: false });
    expect((await call(session, "model.configured", {})).state.model?.mode).toBe("configured");
  } finally {
    server.stop(true);
  }
});

test("invalid page configuration preserves the selected model and pending authority without exposing keys", async () => {
  const session = new SessionRouter();
  const endpoint = "http://127.0.0.1:1234/v1";
  const secret = "old-configuration-secret";
  expect(
    (await call(session, "model.configure", { endpoint, model: "valid", apiKey: secret })).ok,
  ).toBe(true);
  const preview = await call(session, "chat.preview", {
    messages: connectionTestMessages,
  });
  const identity = preview.state.chatDisclosure!.identity;
  await call(session, "chat.authorize", approvalFor(identity));
  for (const invalid of [
    { endpoint: "not a URL", model: "valid", apiKey: "new-invalid-secret" },
    { endpoint, model: "valid", apiKey: "bad\nheader" },
    { endpoint, model: "", apiKey: "new-invalid-secret" },
    { endpoint, model: "valid", apiKey: 42 },
    { endpoint, model: "new-invalid-secret", apiKey: "new-invalid-secret" },
  ]) {
    const result = await session.dispatch("model.configure", invalid);
    expect(result.ok).toBe(false);
    expect(result.state.chatDisclosure?.identity).toBe(identity);
    expect(result.state.chatDisclosure?.authorized).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain("new-invalid-secret");
  }
});

test("rejects historical keys in a new recipient and secret source keys before disclosure", async () => {
  const session = new SessionRouter();
  const endpoint = "http://127.0.0.1:1234/v1";
  const secret = "previous-secret-credential";
  expect(
    (await call(session, "model.configure", { endpoint, model: "one", apiKey: secret })).ok,
  ).toBe(true);
  for (const config of [
    { endpoint, model: `prefix-${secret}`, apiKey: "new-secret" },
    { endpoint: `${endpoint}/${secret}`, model: "two", apiKey: "new-secret" },
    {
      endpoint: `${endpoint}/%2570revious-secret-credential`,
      model: "two",
      apiKey: "new-secret",
    },
  ]) {
    const result = await call(session, "model.configure", config);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  const created = await session.dispatch("planning.create", {
    id: "plan",
    inputs: { task, sources: [{ ...sources[0], [secret]: "hidden in a property name" }] },
  });
  expect(created.ok).toBe(false);
  expect(created.state.plan).toBeNull();
  expect(created.state.disclosure).toBeNull();
  expect(JSON.stringify(created)).not.toContain(secret);
});

test("checks each URL decoding stage without rejecting valid percent escapes", async () => {
  const session = new SessionRouter();
  const endpoint = "http://localhost/v1";
  expect(
    (
      await call(session, "model.configure", {
        endpoint,
        model: "safe",
        apiKey: "private-key%41",
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await call(session, "model.configure", {
        endpoint: `${endpoint}/private-key%41`,
        model: "safe",
        apiKey: "next-private-key",
      })
    ).ok,
  ).toBe(false);
  expect(
    (
      await call(session, "model.configure", {
        endpoint: `${endpoint}/proxy%25route`,
        model: "safe",
        apiKey: "",
      })
    ).ok,
  ).toBe(true);
});

test("reconfiguration revokes chat and plan authority and redacts prior credentials", async () => {
  const oldKey = "previous-private-credential";
  const newKey = "replacement-private-credential";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({ choices: [{ message: { content: `response with ${oldKey}` } }] });
    },
  });
  try {
    const endpoint = `http://127.0.0.1:${server.port}/v1`;
    const session = new SessionRouter();
    const selected = await call(session, "model.configure", {
      endpoint,
      model: "first",
      apiKey: oldKey,
    });
    const selectionId = selectedModel(selected.state).selectionId;
    const reply = await call(session, "chat.send", {
      selectionId,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(reply.ok).toBe(true);
    expect(reply.state.chatTurns.at(-1)?.reply).toBe("response with [redacted]");
    const preview = await call(session, "chat.preview", { messages: connectionTestMessages });
    const chatApproval = approvalFor(preview.state.chatDisclosure!.identity);
    await call(session, "chat.authorize", chatApproval);
    expect(JSON.stringify(reply)).not.toContain(oldKey);
    const draft = await createPlan(session);
    const plan = (
      await call(session, "planning.preview", {
        ...planRef(draft.plan!),
        instructions: "approve me",
      })
    ).state;
    const planApproval = approvalFor(plan.disclosure!.identity);
    await call(session, "planning.authorize", planApproval);
    const changed = await call(session, "model.configure", {
      endpoint,
      model: "second",
      apiKey: newKey,
    });
    expect(changed.ok).toBe(true);
    expect(changed.state.plan?.eligible).toBe(false);
    expect(changed.state.disclosure).toBeNull();
    expect(changed.state).toMatchObject({
      chatTurns: [
        {
          selectionId,
          userText: "hello",
          reply: "response with [redacted]",
          status: "completed",
          progress: { modelRequests: 1, operations: [{ kind: "model", status: "completed" }] },
        },
      ],
    });
    expect(JSON.stringify(changed)).not.toContain(oldKey);
    expect(JSON.stringify(changed)).not.toContain(newKey);
    expect((await call(session, "planning.generate", planApproval)).ok).toBe(false);
    expect((await call(session, "chat.generate", chatApproval)).ok).toBe(false);
    const messages = [{ role: "user", content: oldKey }] as const;
    expect((await call(session, "chat.send", { selectionId, messages })).error?.message).toBe(
      "Model selection does not match",
    );
    const leaked = await call(session, "chat.send", {
      selectionId: selectedModel(changed.state).selectionId,
      messages,
    });
    expect(leaked.error?.message).toBe("Credential disclosure refused");
    expect(JSON.stringify(leaked)).not.toContain(oldKey);
  } finally {
    server.stop(true);
  }
});

test("reconfiguration aborts a running chat before its provider request", async () => {
  const session = new SessionRouter();
  const endpoint = "http://127.0.0.1:1234/v1";
  const selected = await call(session, "model.configure", {
    endpoint,
    model: "first",
    apiKey: "first-private-key",
  });
  const selectionId = selectedModel(selected.state).selectionId;
  const messages = [{ role: "user", content: "hello" }] as const;
  let replacement: Promise<ActionResult> | undefined;
  const unsubscribe = session.subscribe((event) => {
    if (event.stage === "started")
      replacement = call(session, "model.configure", {
        endpoint,
        model: "second",
        apiKey: "second-private-key",
      });
  });
  const interrupted = await call(session, "chat.send", { selectionId, messages });
  unsubscribe();
  expect((await replacement)?.ok).toBe(true);
  expect(interrupted.ok).toBe(false);
  expect(interrupted.state.chat.status).toBe("idle");
  expect(interrupted.state.chatTurns).toMatchObject([{ status: "cancelled", reply: null }]);
  expect((await call(session, "chat.send", { selectionId, messages })).ok).toBe(false);
});

test("configured provider is not called without disclosure and reports a transport failure", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("private provider error body", { status: 503 });
    },
  });
  try {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "test-secret",
        config: { model: "local-test" },
      },
    });
    await call(session, "model.configured", {});
    const created = await call(session, "planning.create", {
      id: "plan",
      inputs: { task, sources },
    });
    const preview = await call(session, "planning.preview", {
      identity: required(created.state.planningSessionIdentity, "planning session identity"),
    });
    if (!preview.state.disclosure) throw new Error("missing disclosure preview");
    const approval = approvalFor(preview.state.disclosure.identity);
    expect((await call(session, "planning.generate", approval)).ok).toBe(false);
    expect(calls).toBe(0);
    expect((await call(session, "planning.authorize", approval)).ok).toBe(true);
    const failed = await call(session, "planning.generate", approval);
    expect(calls).toBe(1);
    expect(failed.ok).toBe(false);
    expect(failed.error?.message).toBe("Configured model request failed");
    expect(JSON.stringify(failed)).not.toContain("test-secret");
    expect(JSON.stringify(failed)).not.toContain("private provider error body");
  } finally {
    server.stop(true);
  }
});

test("refuses a model whose recipient or configuration cannot be displayed without revealing its credential", async () => {
  for (const configuredModel of [
    { endpoint: "http://test.local/v1", apiKey: "test", config: { model: "safe-model" } },
    { endpoint: "http://localhost/v1", apiKey: "secret", config: { model: "secret-model" } },
    { endpoint: "http://localhost/v1", apiKey: "ab\\cd", config: { model: "prefix-ab\\cd" } },
  ]) {
    const session = new SessionRouter({ configuredModel });
    const selected = await call(session, "model.configured", {});
    expect(selected.ok).toBe(false);
    expect(selected.state.model).toBeNull();
    expect(
      (await call(session, "chat.preview", { messages: [{ role: "user", content: "hello" }] })).ok,
    ).toBe(false);
    expect(JSON.stringify(selected)).not.toContain(configuredModel.apiKey);
  }
  const escaped = new SessionRouter({
    configuredModel: {
      endpoint: "http://localhost/v1",
      apiKey: "ab\\cd",
      config: { model: "safe" },
    },
  });
  const selected = await call(escaped, "model.configured", {});
  expect(selected.ok).toBe(true);
  const selectionId = selectedModel(selected.state).selectionId;
  expect(
    (
      await call(escaped, "chat.send", {
        selectionId,
        messages: [{ role: "user", content: "ab\\cd" }],
      })
    ).error?.message,
  ).toBe("Credential disclosure refused");
  const encodedMessage = await call(escaped, "chat.send", {
    selectionId,
    messages: [{ role: "user", content: JSON.stringify({ file: "ab\\cd" }) }],
  });
  expect(encodedMessage.error?.message).toBe("Credential disclosure refused");
  expect(JSON.stringify(encodedMessage)).not.toContain("ab\\\\cd");
  const nestedMessage = await call(escaped, "chat.send", {
    selectionId,
    messages: [
      {
        role: "user",
        content: JSON.stringify({ observation: JSON.stringify({ file: "ab\\cd" }) }),
      },
    ],
  });
  expect(nestedMessage.error?.message).toBe("Credential disclosure refused");
  const unicodeMessage = await call(escaped, "chat.send", {
    selectionId,
    messages: [
      { role: "user", content: JSON.stringify({ observation: '{"token":"ab\\u005ccd"}' }) },
    ],
  });
  expect(unicodeMessage.error?.message).toBe("Credential disclosure refused");
  const keyName = new SessionRouter();
  for (const apiKey of ["model", "Paths"]) {
    const configured = success(
      await call(keyName, "model.configure", {
        endpoint: "http://localhost/v1",
        apiKey,
        model: "safe",
      }),
    );
    expect(selectedModel(configured).config.model).toBe("safe");
  }
});
