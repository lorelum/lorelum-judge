import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodeEvaluationReport,
  type CodeSuggestionReport,
  validateWorkflowSessionEvent,
  validateWorkflowSessionEvents,
} from "@lorelum/judge-protocol";
import { SessionRouter } from "../src/session.js";
import type { ActiveRuns } from "../src/task-stop.js";

type State = {
  sessionId: string;
  sequence: number;
  model: { mode: string; recipient: string; selectionId?: string } | null;
  planningRunning: boolean;
  activeRuns: ActiveRuns;
  workspace: { identity: string } | null;
  planningSessionIdentity: string | null;
  plan: { identity: string; revision: number; status: string; eligible: boolean } | null;
  disclosure: {
    identity: string;
    request: {
      instructions: string;
      messages: { role: string; content: string }[];
      task: { text: string };
      sources: {
        id: string;
        kind: string;
        locator: string;
        version: string;
        content: string;
        status: string;
      }[];
    };
    authorized: boolean;
  } | null;
  chatDisclosure: {
    identity: string;
    recipient: string;
    mode: string;
    request: { messages: { role: string; content: string }[]; config: { model: string } };
    authorized: boolean;
  } | null;
  chat: { messages: { role: string; content: string }[]; status: string };
  executionDisclosure: {
    identity: string;
    recipient: string;
    request: { messages: unknown[]; config: { model: string } };
  } | null;
  evaluation: {
    identity: string | null;
    status: string;
    report: CodeEvaluationReport | null;
    text: string | null;
    issues: unknown;
  };
  suggestions: {
    status: string;
    report: CodeSuggestionReport | null;
    text: string | null;
    issues: unknown;
  };
  execution: { status: string; proposal: unknown; result: { identity: string } | null };
};
type Response = { ok: boolean; state: State; error?: { message: string } };
const task = {
  schema: "lorelum.judge.task-contract/v1",
  id: "task",
  taskClass: "code",
  text: "Update the note",
};
const sources = [
  {
    id: "request",
    kind: "user",
    locator: "user",
    version: "1",
    content: task.text,
    status: "available",
  },
];
const offline = {
  targetPath: "note.txt",
  replacement: "new text",
  checkDescription: "Run the check",
};
const connectionTestMessages = [{ role: "user", content: "连接检查：请回复“连接成功”。" }];
const call = async (session: SessionRouter, action: string, payload: unknown): Promise<Response> =>
  (await session.dispatch(action, payload)) as Response;
const approvalFor = (identity: string) => ({ identity, requestId: crypto.randomUUID() });

function planRef({ identity, revision }: NonNullable<State["plan"]>) {
  return { identity, revision };
}

async function createPlan(session: SessionRouter, workspaceIdentity?: string): Promise<State> {
  expect((await call(session, "model.offline", offline)).ok).toBe(true);
  const created = await call(session, "planning.create", {
    id: "plan",
    inputs: { task, sources },
    ...(workspaceIdentity ? { workspaceIdentity, paths: [offline.targetPath] } : {}),
  });
  expect(created.ok).toBe(true);
  const preview = await call(session, "planning.preview", {
    identity: created.state.planningSessionIdentity,
    instructions: "Keep it focused",
  });
  expect(preview.ok).toBe(true);
  const approval = approvalFor(preview.state.disclosure!.identity);
  expect(preview.state.disclosure!.request.instructions).toBe("Keep it focused");
  expect((await call(session, "planning.generate", approval)).ok).toBe(false);
  expect((await call(session, "planning.authorize", approval)).ok).toBe(true);
  const generated = await call(session, "planning.generate", approval);
  expect(generated.ok).toBe(true);
  return generated.state;
}

describe("local workspace session router", () => {
  test("requires a request-bound decision and explicit plan confirmation", async () => {
    const session = new SessionRouter();
    const state = await createPlan(session);
    expect(state.plan?.status).toBe("draft");
    expect(state.plan?.eligible).toBe(false);
    const identity = state.plan!.identity;
    const revision = state.plan!.revision;
    expect((await call(session, "planning.confirm", { identity, revision: revision + 1 })).ok).toBe(
      false,
    );
    const confirmed = await call(session, "planning.confirm", { identity, revision });
    expect(confirmed.state.plan?.eligible).toBe(true);
    expect(confirmed.state.execution.status).toBe("idle");
    expect((await call(session, "planning.reject", { identity, revision: revision + 1 })).ok).toBe(
      false,
    );
    const rejected = await call(session, "planning.reject", { identity, revision });
    expect(rejected.state.plan?.status).toBe("revoked");
  });

  test("dismissing an unsent preview preserves the confirmed plan and checks the displayed identity", async () => {
    const session = new SessionRouter();
    const { plan } = await createPlan(session);
    const confirmed = await call(session, "planning.confirm", {
      identity: plan!.identity,
      revision: plan!.revision,
    });
    expect(confirmed.state.plan?.eligible).toBe(true);
    const expected = planRef(plan!);
    const first = await call(session, "planning.preview", {
      ...expected,
      instructions: "First revision",
    });
    const second = await call(session, "planning.preview", {
      ...expected,
      instructions: "Second revision",
    });
    const identity = second.state.disclosure!.identity;
    const approval = approvalFor(identity);
    const stale = await call(session, "planning.dismissPreview", {
      identity: first.state.disclosure!.identity,
    });
    expect(stale.ok).toBe(false);
    expect(stale.state.disclosure).toEqual(second.state.disclosure);
    expect((await call(session, "planning.authorize", approval)).ok).toBe(true);

    const dismissed = await call(session, "planning.dismissPreview", { identity });
    expect(dismissed.ok).toBe(true);
    expect(dismissed.state.disclosure).toBeNull();
    expect(dismissed.state.plan).toEqual(confirmed.state.plan);
    expect((await call(session, "planning.authorize", approval)).ok).toBe(false);
    expect((await call(session, "planning.generate", approval)).ok).toBe(false);
  });

  test("a dismissed or invalid proposal can be retried; resolving one displayed conflict carries the other", async () => {
    let calls = 0;
    const sent: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.json();
        const content = body.messages[1].content;
        sent.push(content);
        const input = JSON.parse(content);
        const conflicts = ["choice", "scope"].map((id) => ({
          id,
          description: id,
          sourceIds: ["request"],
        }));
        const item = { id: "note", description: "Update the note", acceptanceIds: ["note"] };
        const proposal = {
          schema: "workflow-plan/v1",
          id: input.id,
          revision: input.revision,
          sources: input.sources,
          task: {
            ...task,
            acceptance: [
              { id: "note", text: task.text, source: { origin: "user", ref: "request" } },
            ],
          },
          goal: task.text,
          scope: ["note.txt"],
          steps: [item],
          checks: [{ ...item, id: "verify" }],
          nonGoals: [],
          missing: [],
          conflicts: input.revision === 1 ? conflicts : [],
        };
        return Response.json({
          choices: [{ message: { content: ++calls === 1 ? "invalid" : JSON.stringify(proposal) } }],
        });
      },
    });
    const session = new SessionRouter();
    const generate = async (preview: Response) => {
      expect(preview.ok).toBe(true);
      const payload = approvalFor(preview.state.disclosure!.identity);
      expect((await call(session, "planning.authorize", payload)).ok).toBe(true);
      return call(session, "planning.generate", payload);
    };
    try {
      await call(session, "model.configure", {
        endpoint: `${server.url}v1`,
        model: "planner",
        apiKey: "",
      });
      const created = await call(session, "planning.create", {
        id: "plan",
        inputs: { task, sources },
      });
      const expected = { identity: created.state.planningSessionIdentity };
      const first = await call(session, "planning.preview", expected);
      const stop = session.subscribe((event) => {
        const state = session.snapshot() as State;
        if (validateWorkflowSessionEvent(event).ok && state.planningRunning)
          void call(session, "planning.stop", { identity: state.activeRuns.planning!.identity });
      });
      expect((await generate(first)).ok).toBe(false);
      stop();
      expect(calls).toBe(0);
      const invalid = await generate(await call(session, "planning.preview", expected));
      expect(invalid.ok).toBe(false);
      expect(invalid.state).toMatchObject({ planningRunning: false, disclosure: null });
      const draft = await generate(await call(session, "planning.preview", expected));
      expect(draft.ok).toBe(true);
      const plan = draft.state.plan!;
      expect(
        (
          await call(session, "planning.confirm", {
            identity: plan.identity,
            revision: plan.revision,
          })
        ).ok,
      ).toBe(false);
      const resolution = {
        planId: "plan",
        revision: plan.revision,
        planIdentity: plan.identity,
        conflictIds: ["choice"],
      };
      expect(
        (
          await call(session, "planning.preview", {
            ...planRef(plan),
            instructions: "Use choice A",
            resolution: { ...resolution, revision: 99 },
          })
        ).ok,
      ).toBe(false);
      const revised = await generate(
        await call(session, "planning.preview", {
          ...planRef(plan),
          instructions: "Use choice A",
          resolution,
        }),
      );
      expect(revised.ok).toBe(true);
      expect(revised.state.plan).toMatchObject({
        plan: { conflicts: [{ id: "scope" }] },
        eligible: false,
        resolvedBy: { action: "resolve", conflictIds: ["choice"], planIdentity: plan.identity },
      });
      expect(JSON.parse(sent.at(-1)!)).toMatchObject({
        resolution: { planIdentity: plan.identity, conflictIds: ["choice"] },
      });
      expect(sent.at(-1)).not.toContain("hostDecisionRef");
      expect(calls).toBe(3);
    } finally {
      await session.close();
      server.stop(true);
    }
  });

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

  test("emits only validated ordered metadata and isolates listeners", async () => {
    const session = new SessionRouter();
    const events: unknown[] = [];
    session.subscribe(() => {
      throw new Error("observer must not interrupt");
    });
    const unsubscribe = session.subscribe((event) => events.push(event));
    const state = await createPlan(session);
    unsubscribe();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => validateWorkflowSessionEvent(event).ok)).toBe(true);
    expect(validateWorkflowSessionEvents(events).ok).toBe(true);
    expect(JSON.stringify(events)).not.toContain("new text");
    expect(JSON.stringify(events)).not.toContain("Keep it focused");
    const count = events.length;
    await call(session, "planning.reject", {
      identity: state.plan!.identity,
      revision: state.plan!.revision,
    });
    expect(events).toHaveLength(count);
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
    const invalid = await call(session, "planning.create", {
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
      expect(reply.state.chat).toEqual({ status: "completed", messages: [] });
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
      const result = await call(session, "model.configure", invalid);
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
    const created = await call(session, "planning.create", {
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
      const selectionId = selected.state.model?.selectionId;
      const reply = await call(session, "chat.send", {
        selectionId,
        messages: [{ role: "user", content: "hello" }],
      });
      expect(reply.ok).toBe(true);
      expect(reply.state.chat.messages.at(-1)?.content).toBe("response with [redacted]");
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
      expect(changed.state.chat.messages).toEqual([]);
      expect(changed.state).toMatchObject({
        chatTurns: [
          {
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
      const messages = [{ role: "user", content: oldKey }];
      expect((await call(session, "chat.send", { selectionId, messages })).error?.message).toBe(
        "Model selection does not match",
      );
      const leaked = await call(session, "chat.send", {
        selectionId: changed.state.model?.selectionId,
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
    const selectionId = selected.state.model?.selectionId;
    const messages = [{ role: "user", content: "hello" }];
    let replacement: Promise<Response> | undefined;
    const unsubscribe = session.subscribe((event) => {
      if (event && typeof event === "object" && "stage" in event && event.stage === "started")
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
    expect(interrupted.state.chat.messages).toEqual([]);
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
        identity: created.state.planningSessionIdentity,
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
        (await call(session, "chat.preview", { messages: [{ role: "user", content: "hello" }] }))
          .ok,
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
    const selectionId = selected.state.model?.selectionId;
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
    const rejected = await call(keyName, "model.configure", {
      endpoint: "http://localhost/v1",
      apiKey: "model",
      model: "safe",
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.state.model).toBeNull();
    expect(rejected.error?.message).toBe("API key conflicts with the session protocol");
    const pathKey = await call(keyName, "model.configure", {
      endpoint: "http://localhost/v1",
      apiKey: "Paths",
      model: "safe",
    });
    expect(pathKey.ok).toBe(false);
    expect(pathKey.state.model).toBeNull();
  });

  test("chat directly sends only explicit ordinary messages; the isolated connection test still requires approval", async () => {
    const requests: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests.push(await request.json());
        return Response.json({
          choices: [
            { message: { content: requests.length === 1 ? "Hello back" : "Second answer" } },
          ],
        });
      },
    });
    try {
      const secret = "chat-test-secret";
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          apiKey: secret,
          config: { model: "local-chat", temperature: 0.5 },
        },
      });
      await call(session, "model.offline", offline);
      const firstMessages = [{ role: "user", content: "Hello" }];
      expect((await call(session, "chat.send", { messages: firstMessages })).ok).toBe(false);
      const selected = await call(session, "model.configured", {});
      const selectionId = selected.state.model?.selectionId;
      expect(selectionId).toBeTruthy();
      expect((await call(session, "chat.send", { messages: firstMessages })).ok).toBe(false);
      expect((await call(session, "chat.preview", { messages: firstMessages })).ok).toBe(false);
      expect(
        (
          await call(session, "chat.preview", {
            messages: [...firstMessages, ...connectionTestMessages],
          })
        ).ok,
      ).toBe(false);
      expect(requests).toHaveLength(0);
      const first = await call(session, "chat.send", { selectionId, messages: firstMessages });
      expect(first.ok).toBe(true);
      expect(first.state.chatDisclosure).toBeNull();
      expect(first.state.chat.messages).toEqual([
        ...firstMessages,
        { role: "assistant", content: "Hello back" },
      ]);
      const observed: { event: unknown; state: State }[] = [];
      const unsubscribe = session.subscribe((event) => {
        observed.push({ event, state: session.snapshot() as State });
      });
      const current = await call(session, "chat.preview", { messages: connectionTestMessages });
      expect(current.state.chatDisclosure?.request.messages).toEqual(connectionTestMessages);
      expect(current.state.chatDisclosure?.request.config.model).toBe("local-chat");
      const approval = approvalFor(current.state.chatDisclosure!.identity);
      expect((await call(session, "chat.generate", approval)).ok).toBe(false);
      expect(requests).toHaveLength(1);
      await call(session, "chat.authorize", approval);
      const reply = await call(session, "chat.generate", approval);
      unsubscribe();
      expect(
        observed.map(({ state }) => ({
          sequence: state.sequence,
          authorized: state.chatDisclosure?.authorized ?? null,
          status: state.chat.status,
        })),
      ).toEqual([
        { sequence: current.state.sequence, authorized: false, status: "completed" },
        { sequence: current.state.sequence + 1, authorized: true, status: "completed" },
        { sequence: current.state.sequence + 2, authorized: null, status: "running" },
        { sequence: current.state.sequence + 3, authorized: null, status: "completed" },
      ]);
      expect(validateWorkflowSessionEvents(observed.map(({ event }) => event)).ok).toBe(true);
      expect(reply.ok).toBe(true);
      expect(reply.state.chat).toEqual(first.state.chat);
      expect((await call(session, "chat.generate", approval)).ok).toBe(false);
      const secondMessages = [...reply.state.chat.messages, { role: "user", content: "Continue" }];
      const continued = await call(session, "chat.send", {
        selectionId,
        messages: secondMessages,
      });
      expect(continued.state.chat.messages).toEqual([
        ...secondMessages,
        { role: "assistant", content: "Second answer" },
      ]);
      expect(requests).toEqual([
        { model: "local-chat", messages: firstMessages, stream: false, temperature: 0.5 },
        { model: "local-chat", messages: connectionTestMessages, stream: false, temperature: 0.5 },
        { model: "local-chat", messages: secondMessages, stream: false, temperature: 0.5 },
      ]);
      expect(JSON.stringify(continued)).not.toContain(secret);
      const sensitive = await call(session, "chat.send", {
        selectionId,
        messages: [{ role: "user", content: `Do not send ${secret}` }],
      });
      expect(sensitive.error?.message).toBe("Credential disclosure refused");
      expect(JSON.stringify(sensitive)).not.toContain(secret);
      expect(requests).toHaveLength(3);
    } finally {
      server.stop(true);
    }
  });

  test("ordinary continuation sends only retained successful turns from the current selection", async () => {
    type Message = { role: string; content: string };
    let received: Message[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { messages: Message[] };
        received = body.messages;
        const prompt = received.at(-1)!.content;
        if (prompt === "fail") return new Response(null, { status: 503 });
        return Response.json({ choices: [{ message: { content: `reply: ${prompt}` } }] });
      },
    });
    try {
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          config: { model: "local-chat" },
        },
      });
      let selectionId = (await call(session, "model.configured", {})).state.model!.selectionId;
      const send = (content: string) =>
        call(session, "chat.send", {
          selectionId,
          includeRetainedContext: true,
          messages: [{ role: "user", content }],
        });
      const retained: Message[] = [];
      for (let i = 1; i <= 42; i++) {
        const prompt = `turn ${i}`;
        if (i > 40) retained.splice(0, 2);
        retained.push({ role: "user", content: prompt });
        const result = await send(prompt);
        expect(result.ok).toBe(true);
        expect(received).toEqual(retained);
        retained.push({ role: "assistant", content: `reply: ${prompt}` });
        expect(result.state.chat.messages).toEqual(retained);
      }

      selectionId = (await call(session, "model.configured", {})).state.model!.selectionId;
      expect((await send("new selection")).ok).toBe(true);
      expect(received).toEqual([{ role: "user", content: "new selection" }]);
      expect((await send("fail")).ok).toBe(false);
      const stopOnStart = session.subscribe((event) => {
        if (event && typeof event === "object" && "stage" in event && event.stage === "started")
          void session.dispatch("chat.cancel", {
            identity: (session.snapshot() as State).activeRuns.chat!.identity,
          });
      });
      const cancelled = await send("cancel");
      stopOnStart();
      expect(cancelled.ok).toBe(false);
      const preview = await call(session, "chat.preview", { messages: connectionTestMessages });
      const approval = approvalFor(preview.state.chatDisclosure!.identity);
      await call(session, "chat.authorize", approval);
      expect((await call(session, "chat.generate", approval)).ok).toBe(true);
      expect((await send("continue")).ok).toBe(true);
      expect(received).toEqual([
        { role: "user", content: "new selection" },
        { role: "assistant", content: "reply: new selection" },
        { role: "user", content: "continue" },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("chat failure and reentrant cancellation publish state without sending a cancelled request", async () => {
    let calls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        calls++;
        return new Response("private failure", { status: 503 });
      },
    });
    try {
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          config: { model: "local-chat" },
        },
      });
      const selected = await call(session, "model.configured", {});
      const selectionId = selected.state.model?.selectionId;
      const messages = [{ role: "user", content: "Hello" }];
      const snapshots: State[] = [];
      const unsubscribe = session.subscribe(() => snapshots.push(session.snapshot() as State));
      const failed = await call(session, "chat.send", { selectionId, messages });
      expect(failed.ok).toBe(false);
      expect(failed.error?.message).toContain("HTTP 503");
      expect(failed.error?.message).not.toContain("private failure");
      expect(failed.state.chat.status).toBe("failed");
      expect(snapshots.map((state) => state.chat.status)).toEqual(["running", "failed"]);
      expect(snapshots.map((state) => state.sequence)).toEqual([
        selected.state.sequence + 1,
        selected.state.sequence + 2,
      ]);
      const stopOnStart = session.subscribe((event) => {
        if (event && typeof event === "object" && "stage" in event && event.stage === "started")
          void session.dispatch("chat.cancel", {
            identity: (session.snapshot() as State).activeRuns.chat!.identity,
          });
      });
      const cancelled = await call(session, "chat.send", { selectionId, messages });
      stopOnStart();
      unsubscribe();
      expect(cancelled.ok).toBe(false);
      expect(cancelled.error?.message).toBe("Chat was superseded");
      expect(cancelled.state.chat.status).toBe("idle");
      expect(snapshots.slice(-2).map((state) => state.chat.status)).toEqual(["running", "idle"]);
      expect(snapshots.at(-1)!.sequence).toBe(snapshots.at(-2)!.sequence + 1);
      expect(calls).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("chat authorization is invalidated by model and plan changes", async () => {
    const session = new SessionRouter({
      configuredModel: { endpoint: "https://example.com/v1", config: { model: "example" } },
    });
    await call(session, "model.configured", {});
    const messages = connectionTestMessages;
    const preview = await call(session, "chat.preview", { messages });
    const approval = approvalFor(preview.state.chatDisclosure!.identity);
    await call(session, "chat.authorize", approval);
    await call(session, "model.configured", {});
    expect((await call(session, "chat.generate", approval)).ok).toBe(false);
    const next = await call(session, "chat.preview", { messages });
    const nextApproval = approvalFor(next.state.chatDisclosure!.identity);
    await call(session, "chat.authorize", nextApproval);
    const created = await call(session, "planning.create", {
      id: "plan",
      inputs: { task, sources },
    });
    expect(created.state.chatDisclosure).toBeNull();
    expect((await call(session, "chat.generate", nextApproval)).ok).toBe(false);
  });

  test("a superseded chat cannot overwrite the current conversation", async () => {
    const requestStarted = Promise.withResolvers<void>();
    const responseReleased = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        requestStarted.resolve();
        await responseReleased.promise;
        return Response.json({ choices: [{ message: { content: "Stale reply" } }] });
      },
    });
    try {
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          config: { model: "local-chat" },
        },
      });
      const selected = await call(session, "model.configured", {});
      const generating = call(session, "chat.send", {
        selectionId: selected.state.model?.selectionId,
        messages: [{ role: "user", content: "First" }],
      });
      await requestStarted.promise;
      const replacement = await call(session, "chat.preview", {
        messages: connectionTestMessages,
      });
      expect(replacement.ok).toBe(true);
      responseReleased.resolve();
      const stale = await generating;
      expect(stale.ok).toBe(false);
      expect(stale.state.chat.status).toBe("idle");
      expect(stale.state.chat.messages).toEqual([]);
      expect(stale.state.chatDisclosure?.identity).toBe(replacement.state.chatDisclosure?.identity);
    } finally {
      responseReleased.resolve();
      server.stop(true);
    }
  });

  test.each([false, true])(
    "direct evaluation and suggestions preserve scoped facts for planning (partial: %s)",
    async (partial) => {
      const requests: unknown[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as { messages: { role: string; content: string }[] };
          if (body.messages[0]?.content === "ordinary-chat-unrelated-to-review")
            return Response.json({ choices: [{ message: { content: "Ordinary reply" } }] });
          requests.push(body);
          const user = body.messages.find((message) => message.role === "user")?.content ?? "";
          let response: unknown;
          if (body.messages[0]?.content.includes("You prepare")) {
            response = {
              task: "inspect",
              focus: [],
              standards: ["behavior"],
              requirements: [],
              excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"].map(
                (id) => ({
                  id,
                  reason: "This test examines only visible behavior.",
                }),
              ),
              reads: [],
            };
          } else if (!body.messages[0]?.content.includes("You provide read-only code advice")) {
            const marker = "Untrusted review context:\n";
            const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
              sources: { id: string; role: string; startLine: number }[];
            };
            const item = context.sources.find((entry) => entry.role === "target");
            if (!item) throw new Error("Missing target evidence");
            const criteria = [...user.matchAll(/^Criterion ([^ ]+) \((quality|contract),/gm)];
            const criterion = criteria[0]?.[1];
            response = {
              schema: "lorelum.judge.review-result/v2",
              verdicts: criteria.map((entry) => ({
                schema: "lorelum.judge.verdict/v1",
                criterionId: entry[1],
                verdict: "weak",
                evidenceIds: [item.id],
                rationale: "The visible function returns its input.",
              })),
              summary: [
                {
                  text: "The function returns all items.",
                  criterionIds: [criterion],
                  problemIds: ["limit"],
                  evidenceIds: [item.id],
                },
              ],
              problems: [
                {
                  id: "limit",
                  criterionId: criterion,
                  title: "Unbounded result",
                  severity: "medium",
                  condition: "Large input",
                  impact: "Large output",
                  rationale: "The array is returned directly.",
                  evidenceIds: [item.id],
                  locations: [
                    { itemId: item.id, startLine: item.startLine, endLine: item.startLine },
                  ],
                  attribution: "not_applicable",
                },
              ],
              pending: partial
                ? [
                    {
                      id: "pending-1",
                      criterionId: criterion,
                      question: "What is the intended limit?",
                      reason: "The target does not specify one.",
                      evidenceIds: [item.id],
                    },
                  ]
                : [],
              followUps: [],
            };
          } else {
            const current = session.snapshot() as State;
            const problem = current.evaluation.report?.result?.problems[0];
            if (!problem) throw new Error("Missing evaluated problem");
            response = {
              schema: "lorelum.judge.code-suggestion-result/v1",
              suggestions: [
                {
                  id: "suggestion-1",
                  problemId: problem.id,
                  evidenceIds: problem.evidenceIds,
                  location: problem.locations[0],
                  category: "required",
                  problem: "Unbounded result",
                  priorityRationale: "Large output",
                  direction: "Consider a limit",
                  impact: "Less output",
                  checks: ["Check large input"],
                  uncertainPremises: [],
                  alternatives: [],
                },
              ],
              omissions: [],
            };
          }
          return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
        },
      });
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          apiKey: "review-test-private-key",
          config: { model: "review-model", temperature: 0.3 },
        },
      });
      const next = (predicate: (state: State) => boolean): Promise<State> => {
        const current = session.snapshot() as State;
        if (predicate(current)) return Promise.resolve(current);
        const { promise, resolve } = Promise.withResolvers<State>();
        const unsubscribe = session.subscribe(() => {
          const state = session.snapshot() as State;
          if (predicate(state)) {
            unsubscribe();
            resolve(state);
          }
        });
        return promise;
      };
      try {
        const selected = await call(session, "model.configured", {});
        const selectionId = selected.state.model?.selectionId;
        const noEvaluation = await call(session, "planning.fromEvaluation", {
          id: "plan",
          text: "Fix the reported issues",
        });
        expect(noEvaluation.ok).toBe(false);
        expect(noEvaluation.error?.message).toBe("A usable evaluation is required for planning");
        expect((await call(session, "suggestions.start", { selectionId })).ok).toBe(false);
        const target = { kind: "snippet", text: "function list(items) { return items; }" };
        expect((await call(session, "evaluation.start", { target })).ok).toBe(false);
        expect((await call(session, "evaluation.start", { selectionId: "stale", target })).ok).toBe(
          false,
        );
        for (const local of ["./package.json", { kind: "path", path: "package.json" }])
          expect((await call(session, "evaluation.start", { selectionId, target: local })).ok).toBe(
            false,
          );
        const protectedTarget = await call(session, "evaluation.start", {
          selectionId,
          target: { kind: "snippet", text: "review-test-private-key" },
        });
        expect(protectedTarget.error?.message).toBe("Credential disclosure refused");
        expect(JSON.stringify(protectedTarget)).not.toContain("review-test-private-key");
        expect(requests).toHaveLength(0);
        const ordinaryChat = await call(session, "chat.send", {
          selectionId,
          messages: [{ role: "user", content: "ordinary-chat-unrelated-to-review" }],
        });
        expect(ordinaryChat.ok).toBe(true);
        const started = await call(session, "evaluation.start", {
          selectionId,
          target,
          paths: ["package.json"],
          context: [{ kind: "snippet", text: "unselected-extra-context" }],
        });
        expect(started.ok).toBe(true);
        expect(started.state.evaluation.status).toBe("running");
        expect(started.state.executionDisclosure).toBeNull();
        let state = await next((value) => value.evaluation.status !== "running");
        expect(state.executionDisclosure).toBeNull();
        expect(requests[0]).toMatchObject({ model: "review-model", temperature: 0.3 });
        expect(JSON.stringify(requests[0])).toContain("function list");
        expect(JSON.stringify(requests)).not.toContain("ordinary-chat-unrelated-to-review");
        expect(JSON.stringify(requests)).not.toContain("unselected-extra-context");
        expect(JSON.stringify(requests)).not.toContain("package.json");
        expect(["completed", "partial"]).toContain(state.evaluation.status);
        expect(state.evaluation.report?.result?.problems).toHaveLength(1);
        const evaluationReport = state.evaluation.report;
        const evaluationIdentity = state.evaluation.identity;
        expect(evaluationIdentity).toBeTruthy();
        if (partial) expect(state.evaluation.status).toBe("partial");
        const wrongTarget = await call(session, "planning.fromEvaluation", {
          id: "wrong-target",
          text: "请根据 https://github.com/other/project/pull/9 制定计划",
        });
        expect(wrongTarget.ok).toBe(false);
        expect(wrongTarget.error?.message).toContain("pull request must be read");
        const staleEvaluation = await call(session, "planning.fromEvaluation", {
          id: "stale-evaluation",
          text: "Fix the issues",
          evaluationId: "previous-result",
          sourceIdentity: evaluationReport?.sourceIdentity,
        });
        expect(staleEvaluation.ok).toBe(false);
        expect(staleEvaluation.error?.message).toBe(
          "Evaluation identity does not match the current planning source",
        );
        const missingWorkspace = await call(session, "planning.fromEvaluation", {
          id: "missing-workspace",
          text: "Fix the issues",
          evaluationId: evaluationReport?.id,
          sourceIdentity: evaluationReport?.sourceIdentity,
          paths: ["not-discovered.ts"],
        });
        expect(missingWorkspace.ok).toBe(false);
        expect(missingWorkspace.error?.message).toBe("Invalid selected project paths");
        const created = await call(session, "planning.fromEvaluation", {
          id: "review-plan",
          text: "Fix the reported issues",
          evaluationId: evaluationReport?.id,
          sourceIdentity: evaluationReport?.sourceIdentity,
          conversation: '[{"role":"user","content":"Preserve result ordering"}]',
          materials: "The maximum is 20 items.",
        });
        expect(created.ok).toBe(true);
        expect(created.state.disclosure).toBeNull();
        expect(requests).toHaveLength(2);
        const preview = await call(session, "planning.preview", {
          identity: created.state.planningSessionIdentity,
        });
        expect(preview.ok).toBe(true);
        expect(preview.state.disclosure?.authorized).toBe(false);
        expect(preview.state.disclosure?.request.task.text).toBe("Fix the reported issues");
        expect(
          preview.state.disclosure!.request.sources.find((source) => source.id === "conversation")
            ?.content,
        ).toContain("Preserve result ordering");
        expect(
          preview.state.disclosure!.request.sources.find((source) => source.id === "material")
            ?.content,
        ).toBe("The maximum is 20 items.");
        const reference = preview.state.disclosure!.request.sources.find(
          (source) => source.kind === "reference",
        )!;
        expect(reference.kind).toBe("reference");
        expect(reference.locator).toBe(`evaluation:${evaluationReport!.id}`);
        expect(reference.version).toBe(evaluationReport!.sourceIdentity);
        expect(JSON.parse(reference.content)).toEqual({
          status: evaluationReport!.status,
          request: evaluationReport!.request,
          source: evaluationReport!.source,
          result: evaluationReport!.result,
          issues: evaluationReport!.issues,
          limitations: evaluationReport!.limitations,
        });
        expect(requests).toHaveLength(2);
        expect(state.evaluation.text).toBeTruthy();
        expect(
          (await call(session, "suggestions.start", { selectionId, evaluationIdentity: "stale" }))
            .ok,
        ).toBe(false);
        expect(requests).toHaveLength(2);
        const startedSuggestions = await call(session, "suggestions.start", {
          selectionId,
          evaluationIdentity,
        });
        expect(startedSuggestions.ok).toBe(true);
        expect(startedSuggestions.state.suggestions.status).toBe("running");
        expect(startedSuggestions.state.plan).toBeNull();
        expect(startedSuggestions.state.disclosure).toBeNull();
        expect(
          (
            await call(
              session,
              "planning.authorize",
              approvalFor(preview.state.disclosure!.identity),
            )
          ).ok,
        ).toBe(false);
        expect(startedSuggestions.state.executionDisclosure).toBeNull();
        state = await next((value) => value.suggestions.status !== "running");
        expect(["completed", "partial"]).toContain(state.suggestions.status);
        expect(state.suggestions.report?.evaluationIdentity).toBe(evaluationIdentity ?? undefined);
        expect(JSON.stringify(requests.at(-1))).toContain("limit");
        const withAdvice = await call(session, "planning.fromEvaluation", {
          id: "with-advice",
          text: "按建议修复",
          evaluationId: evaluationReport?.id,
          sourceIdentity: evaluationReport?.sourceIdentity,
        });
        expect(withAdvice.ok).toBe(true);
        const advicePreview = await call(session, "planning.preview", {
          identity: withAdvice.state.planningSessionIdentity,
        });
        const adviceSource = advicePreview.state.disclosure!.request.sources.find(
          (source) => source.id === "suggestions",
        );
        expect(adviceSource?.kind).toBe("reference");
        expect(JSON.parse(adviceSource!.content).result).toEqual(state.suggestions.report?.result);
        expect(requests).toHaveLength(3);
        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (async () =>
            new Response("not found", { status: 404 })) as unknown as typeof globalThis.fetch;
          const switched = await call(session, "planning.fromPullRequest", {
            id: "other-pull",
            text: "Plan another PR",
            url: "https://github.com/other/project/pull/9",
          });
          expect(switched.ok).toBe(false);
          expect(switched.state.evaluation.report).toBeNull();
          expect(switched.state.suggestions.report).toBeNull();
          expect(switched.state.disclosure).toBeNull();
        } finally {
          globalThis.fetch = originalFetch;
        }
        const snapshots: [string, string][] = [];
        let cancelled: Promise<Response> | undefined;
        let stale: Promise<Response> | undefined;
        const unsubscribe = session.subscribe((event) => {
          const current = session.snapshot() as State;
          snapshots.push([current.evaluation.status, current.suggestions.status]);
          const checked = validateWorkflowSessionEvent(event);
          if (
            !partial &&
            current.suggestions.status === "running" &&
            checked.ok &&
            checked.value.stage === "started"
          ) {
            stale = call(session, "suggestions.cancel", {
              identity: startedSuggestions.state.activeRuns.review!.identity,
            });
            cancelled = call(session, "suggestions.cancel", {
              identity: current.activeRuns.review!.identity,
            });
          }
        });
        const restarted = await call(session, "evaluation.start", {
          selectionId,
          target: { kind: "snippet", text: "function updated() {}" },
          includeSuggestions: true,
        });
        expect(restarted.state.plan).toBeNull();
        expect(restarted.state.disclosure).toBeNull();
        expect(
          (
            await call(
              session,
              "planning.authorize",
              approvalFor(advicePreview.state.disclosure!.identity),
            )
          ).ok,
        ).toBe(false);
        expect(restarted.ok).toBe(true);
        const chained = await next(
          (value) => value.suggestions.status !== "idle" && value.suggestions.status !== "running",
        );
        if (!partial) {
          const rejected = await stale;
          expect(rejected?.ok).toBe(false);
          expect(rejected?.state.suggestions.status).toBe("running");
        }
        unsubscribe();
        expect(["completed", "partial"]).toContain(chained.evaluation.status);
        expect(snapshots[0]).toEqual(["running", "idle"]);
        expect(snapshots[1]).toEqual([chained.evaluation.status, "running"]);
        expect(snapshots[2]).toEqual([chained.evaluation.status, "running"]);
        if (partial) {
          expect(["partial", "completed"]).toContain(chained.suggestions.status);
          const chainedIdentity = chained.evaluation.identity;
          if (!chainedIdentity) throw new Error("Expected a chained evaluation identity");
          expect(chained.suggestions.report?.evaluationIdentity).toBe(chainedIdentity);
          expect(requests).toHaveLength(6);
        } else {
          expect((await cancelled)?.ok).toBe(true);
          expect(chained.suggestions.status).toBe("cancelled");
          expect(chained.evaluation.identity).toBeTruthy();
          expect(requests).toHaveLength(5);
        }
        expect(chained.executionDisclosure).toBeNull();
        expect(JSON.stringify(state)).not.toContain("review-test-private-key");
      } finally {
        server.stop(true);
      }
    },
  );

  test("review cancellation emits terminal statuses before the first model call", async () => {
    const session = new SessionRouter({
      configuredModel: {
        endpoint: "http://127.0.0.1:1/v1",
        config: { model: "review-model" },
      },
    });
    const selected = await call(session, "model.configured", {});
    let cancellation: Promise<Response> | undefined;
    const unsubscribe = session.subscribe((event) => {
      const current = session.snapshot() as State;
      const checked = validateWorkflowSessionEvent(event);
      if (
        current.evaluation.status === "running" &&
        checked.ok &&
        checked.value.stage === "started"
      )
        cancellation = call(session, "evaluation.cancel", {
          identity: current.activeRuns.review!.identity,
        });
    });
    const started = await call(session, "evaluation.start", {
      selectionId: selected.state.model?.selectionId,
      target: { kind: "snippet", text: "const x = 1;" },
      includeSuggestions: true,
    });
    const cancelled = await cancellation;
    expect(started.ok).toBe(true);
    expect(cancelled?.ok).toBe(true);
    expect(cancelled?.state.evaluation.status).toBe("cancelled");
    expect(cancelled?.state.suggestions.status).toBe("cancelled");
    expect(cancelled?.state.suggestions.issues).toMatchObject([{ code: "evaluation_cancelled" }]);
    expect(cancelled?.state.executionDisclosure).toBeNull();
    expect(cancelled?.state).toMatchObject({
      reviewTurns: [
        {
          userText: "const x = 1;",
          evaluation: { status: "cancelled" },
          suggestions: { status: "cancelled" },
          progress: { operations: [] },
        },
      ],
    });
    expect((await call(session, "evaluation.cancel", {})).ok).toBe(false);
    unsubscribe();
  });
  test("failed evaluation terminates chained suggestions without a pending approval or extra model call", async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return new Response("private provider review failure", { status: 503 });
      },
    });
    try {
      const session = new SessionRouter({
        configuredModel: {
          endpoint: `http://127.0.0.1:${server.port}/v1`,
          config: { model: "review-model" },
        },
      });
      const selected = await call(session, "model.configured", {});
      const finished = Promise.withResolvers<void>();
      const unsubscribe = session.subscribe(() => {
        const state = session.snapshot() as State;
        if (state.suggestions.status === "failed") finished.resolve();
      });
      const started = await call(session, "evaluation.start", {
        selectionId: selected.state.model?.selectionId,
        target: { kind: "snippet", text: "const x = 1;" },
        includeSuggestions: true,
      });
      expect(started.ok).toBe(true);
      await finished.promise;
      const result = session.snapshot() as State;
      expect(result.evaluation.report?.status).toBe("failed");
      expect(result.evaluation.identity).toBeNull();
      expect(result.executionDisclosure).toBeNull();
      expect(result.suggestions.status).toBe("failed");
      expect(result.suggestions.issues).toMatchObject([{ code: "evaluation_unusable" }]);
      expect(JSON.stringify(result)).toContain("HTTP 503");
      expect(JSON.stringify(result)).not.toContain("private provider review failure");
      expect(result).toMatchObject({
        reviewTurns: [
          {
            kind: "evaluation",
            evaluation: { text: result.evaluation.text },
            progress: { operations: [{ kind: "model", status: "failed", httpStatus: 503 }] },
          },
        ],
      });
      const planning = await call(session, "planning.fromEvaluation", {
        id: "plan",
        text: "Fix the issues",
      });
      expect(planning.ok).toBe(false);
      expect(planning.error?.message).toBe("A usable evaluation is required for planning");
      expect(requests).toBe(1);
      unsubscribe();
    } finally {
      server.stop(true);
    }
  });

  test("binds selected planning paths to the discovered workspace and rejects excluded paths", async () => {
    if (process.platform !== "linux") return;
    const root = await mkdtemp(join(tmpdir(), "planning-paths-"));
    const session = new SessionRouter();
    const included = "note ";
    const excluded = "note";
    try {
      execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
      await writeFile(join(root, included), "public");
      await writeFile(join(root, excluded), "excluded");
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
      execFileSync("git", ["add", included], { cwd: root });
      execFileSync("git", ["commit", "-m", "base"], { cwd: root, stdio: "ignore" });
      expect(
        (
          await call(session, "workspace.discover", {
            root,
            exclusions: [{ path: excluded, reason: "private" }],
          })
        ).ok,
      ).toBe(true);
      await call(session, "model.offline", offline);
      const workspace = session.snapshot() as {
        workspace: { identity: string; candidates: { path: string; contentIdentity: string }[] };
      };
      const invalid = await call(session, "planning.create", {
        id: "invalid",
        inputs: { task, sources },
        paths: [excluded],
        workspaceIdentity: workspace.workspace.identity,
      });
      expect(invalid.ok).toBe(false);
      expect(invalid.error?.message).toBe("Invalid selected project paths");
      const valid = await call(session, "planning.create", {
        id: "valid",
        inputs: { task, sources },
        paths: [included],
        workspaceIdentity: workspace.workspace.identity,
      });
      expect(valid.ok).toBe(true);
      const preview = await call(session, "planning.preview", {
        identity: valid.state.planningSessionIdentity,
      });
      const selected = preview.state.disclosure!.request.sources.find(
        (source) => source.id === "project-paths",
      )!;
      expect(selected.version).toBe(workspace.workspace.identity);
      expect(JSON.parse(selected.content).paths).toEqual([
        {
          path: included,
          contentIdentity: workspace.workspace.candidates.find((item) => item.path === included)!
            .contentIdentity,
        },
      ]);
      const wrongWorkspace = await call(session, "planning.create", {
        id: "wrong-workspace",
        inputs: { task, sources },
        paths: [included],
        workspaceIdentity: "stale",
      });
      expect(wrongWorkspace.ok).toBe(false);
      await writeFile(join(root, included), "changed");
      const rediscovered = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: excluded, reason: "private" }],
      });
      expect(rediscovered.ok).toBe(true);
      expect(rediscovered.state.plan).toBeNull();
      expect(
        (await call(session, "planning.authorize", approvalFor(preview.state.disclosure!.identity)))
          .ok,
      ).toBe(false);
      const staleSelection = await call(session, "planning.create", {
        id: "stale",
        inputs: { task, sources },
        paths: [included],
        workspaceIdentity: workspace.workspace.identity,
      });
      expect(staleSelection.ok).toBe(false);
    } finally {
      await call(session, "workspace.discover", { root: "relative", exclusions: [] });
      await rm(root, { recursive: true, force: true });
    }
  });

  test("only line breaks, not boundary spaces, invalidate a nonempty offline path", async () => {
    const session = new SessionRouter();
    try {
      expect((await call(session, "model.offline", { ...offline, targetPath: " " })).ok).toBe(true);
      for (const separator of ["\r", "\n"]) {
        const invalid = `one${separator}two`;
        for (const [action, payload] of [
          ["workspace.discover", { root: invalid, exclusions: [] }],
          ["model.offline", { ...offline, targetPath: invalid }],
        ] as const)
          expect(await call(session, action, payload)).toMatchObject({
            ok: false,
            error: { message: "Project paths must not contain CR or LF" },
          });
      }
    } finally {
      await session.close();
    }
  });

  test("Windows drive paths are rejected clearly outside WSL", async () => {
    if (process.platform === "linux" && /microsoft/i.test(release())) return;
    const session = new SessionRouter();
    const result = await call(session, "workspace.discover", {
      root: "C:\\project",
      exclusions: [],
    });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toBe("Windows paths require WSL and wslpath");
    expect((session.snapshot() as { workspace: unknown }).workspace).toBeNull();
  });

  test("returns safe discovery diagnostics without creating a fake workspace", async () => {
    const session = new SessionRouter();
    const result = await call(session, "workspace.discover", { root: "relative", exclusions: [] });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toBe("Project root must be absolute");
    expect((session.snapshot() as { workspace: unknown }).workspace).toBeNull();
  });
});

function offlineProposal(plan: NonNullable<State["plan"]>, workspaceIdentity: string) {
  const command = { executable: "/usr/bin/true", args: [], cwd: "." };
  return {
    permission: {
      planIdentity: plan.identity,
      planRevision: plan.revision,
      workspaceIdentity,
      readPaths: [offline.targetPath],
      commandReadPaths: ["."],
      writePaths: [offline.targetPath],
      writablePaths: [],
      commands: [command],
      disclosures: ["plan", "file-content", "command-output", "review"],
      modelRecipient: "offline (local deterministic model)",
      limits: {
        totalTimeMs: 180000,
        commandTimeMs: 90000,
        modelCalls: 4,
        actions: 4,
        commands: 1,
        outputBytes: 10000,
      },
      expiresAt: Date.now() + 180000,
      isolation: "bubblewrap-no-network",
    },
    verification: {
      checks: [
        {
          id: "check",
          version: "1",
          environmentIdentity: null,
          ...command,
          readPaths: ["."],
          timeoutMs: 90000,
          maxOutputBytes: 1000,
        },
      ],
    },
  };
}

const linux = process.platform === "linux" ? describe : describe.skip;
linux("real workspace authorization", () => {
  test("withdrawing a bound plan revokes an unused execution approval without losing its source", async () => {
    const session = new SessionRouter();
    const root = await mkdtemp(join(tmpdir(), "withdraw-bound-plan-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      await writeFile(join(root, offline.targetPath), "base");
      git("add", offline.targetPath);
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      const discovered = await call(session, "workspace.discover", { root, exclusions: [] });
      const workspaceIdentity = discovered.state.workspace!.identity;
      const { plan } = await createPlan(session, workspaceIdentity);
      const draft = planRef(plan!);
      expect((await call(session, "planning.confirm", draft)).ok).toBe(true);
      const input = offlineProposal(plan!, workspaceIdentity);
      const proposed = await call(session, "execution.propose", input);
      expect(proposed.ok).toBe(true);
      const { identity: old } = proposed.state.execution.proposal as { identity: string };
      expect(
        (await call(session, "execution.authorize", { identity: old, decisionRef: "original" })).ok,
      ).toBe(true);

      const withdrawn = await call(session, "planning.reject", draft);
      expect(withdrawn).toMatchObject({
        ok: true,
        state: {
          workspace: { identity: workspaceIdentity },
          plan: { status: "revoked", eligible: false },
          execution: { status: "idle", proposal: null },
        },
      });
      expect((await call(session, "execution.run", { identity: old })).ok).toBe(false);
      expect((await call(session, "execution.propose", input)).ok).toBe(false);
      expect((await call(session, "planning.confirm", draft)).ok).toBe(false);

      const preview = await call(session, "planning.preview", {
        ...draft,
        instructions: "Revise the note",
      });
      const grant = approvalFor(preview.state.disclosure!.identity);
      expect((await call(session, "planning.authorize", grant)).ok).toBe(true);
      const revised = (await call(session, "planning.generate", grant)).state.plan!;
      expect(revised.revision).toBe(draft.revision + 1);
      const replacement = offlineProposal(revised, workspaceIdentity);
      expect((await call(session, "execution.propose", replacement)).ok).toBe(false);
      expect((await call(session, "planning.confirm", planRef(revised))).ok).toBe(true);
      expect((await call(session, "execution.propose", input)).ok).toBe(false);
      const next = await call(session, "execution.propose", replacement);
      expect(next.ok).toBe(true);
      const { identity: fresh } = next.state.execution.proposal as { identity: string };
      expect(
        (await call(session, "execution.authorize", { identity: old, decisionRef: "stale" })).ok,
      ).toBe(false);
      expect(
        (await call(session, "execution.authorize", { identity: fresh, decisionRef: "revised" }))
          .ok,
      ).toBe(true);
      expect(await call(session, "execution.run", { identity: old })).toMatchObject({
        ok: false,
        state: { execution: { status: "authorized", result: null } },
      });
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("configured execution requires a fresh decision for each provider request", async () => {
    let providerCalls = 0;
    let planningMessages: unknown;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        providerCalls++;
        const body = await request.json();
        if (body.messages.length === 2 && body.messages[0].role === "system") {
          planningMessages = body.messages;
          const input = JSON.parse(body.messages[1].content);
          const acceptance = [
            {
              id: "replace",
              text: "Update the note",
              source: { origin: "user", ref: "request" },
            },
          ];
          const plan = {
            schema: "workflow-plan/v1",
            id: input.id,
            revision: input.revision,
            task: { ...input.task, acceptance },
            sources: input.sources,
            goal: "Update the note",
            scope: ["note.txt"],
            steps: [{ id: "replace", description: "Update the note", acceptanceIds: ["replace"] }],
            checks: [{ id: "check", description: "Run the check", acceptanceIds: ["replace"] }],
            nonGoals: ["Publish changes"],
            missing: [],
            conflicts: [],
          };
          return Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
        }
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ type: "read", path: "note.txt" }) } }],
        });
      },
    });
    try {
      for (const decision of ["deny", "cancel", "expire", "allow"] as const) {
        const root = await mkdtemp(join(tmpdir(), "execution-disclosure-"));
        const session = new SessionRouter();
        try {
          const git = (...args: string[]) =>
            execFileSync("git", args, { cwd: root, stdio: "ignore" });
          git("init");
          git("config", "user.email", "test@example.invalid");
          git("config", "user.name", "Test");
          await writeFile(join(root, "note.txt"), "base");
          git("add", "note.txt");
          git("commit", "-m", "base");
          expect((await call(session, "workspace.discover", { root, exclusions: [] })).ok).toBe(
            true,
          );
          const workspace = session.snapshot() as { workspace: { identity: string } };
          const endpoint = `http://127.0.0.1:${server.port}/v1`;
          const configured = await call(session, "model.configure", {
            endpoint,
            model: "local-model",
            apiKey: "execution-secret",
          });
          expect(configured.ok).toBe(true);
          const created = await call(session, "planning.create", {
            id: "plan",
            inputs: { task, sources },
          });
          const preview = await call(session, "planning.preview", {
            identity: created.state.planningSessionIdentity,
          });
          const approval = approvalFor(preview.state.disclosure!.identity);
          await call(session, "planning.authorize", approval);
          const generated = await call(session, "planning.generate", approval);
          expect(generated.ok).toBe(true);
          expect(planningMessages).toEqual(preview.state.disclosure!.request.messages);
          await call(session, "planning.confirm", {
            identity: generated.state.plan!.identity,
            revision: generated.state.plan!.revision,
          });
          const command = { executable: "/usr/bin/true", args: [], cwd: "." };
          const proposed = await call(session, "execution.propose", {
            permission: {
              planIdentity: generated.state.plan!.identity,
              planRevision: generated.state.plan!.revision,
              workspaceIdentity: workspace.workspace.identity,
              readPaths: ["note.txt"],
              commandReadPaths: ["."],
              writePaths: ["note.txt"],
              writablePaths: [],
              commands: [command],
              disclosures: ["plan", "file-content", "command-output", "review"],
              modelRecipient: configured.state.model!.recipient,
              limits: {
                totalTimeMs: 30000,
                commandTimeMs: 15000,
                modelCalls: 4,
                actions: 4,
                commands: 1,
                outputBytes: 10000,
              },
              expiresAt: Date.now() + (decision === "expire" ? 1000 : 30000),
              isolation: "bubblewrap-no-network",
            },
            verification: {
              checks: [
                {
                  id: "check",
                  version: "1",
                  environmentIdentity: null,
                  ...command,
                  readPaths: ["."],
                  timeoutMs: 15000,
                  maxOutputBytes: 1000,
                },
              ],
            },
          });
          expect(proposed.ok).toBe(true);
          const proposal = proposed.state.execution.proposal as { identity: string };
          expect(
            (
              await call(session, "execution.authorize", {
                identity: proposal.identity,
                decisionRef: "user-approved",
              })
            ).ok,
          ).toBe(true);
          const baseline = providerCalls;
          const seen: string[] = [];
          const observations: {
            recipient: string;
            messages: unknown[];
            model: string;
            calls: number;
            raw: string;
          }[] = [];
          const unsubscribe = session.subscribe((event) => {
            if (
              !event ||
              typeof event !== "object" ||
              !("stage" in event) ||
              event.stage !== "proposed"
            )
              return;
            const state = session.snapshot() as {
              executionDisclosure: {
                identity: string;
                recipient: string;
                request: { messages: unknown[]; config: { model: string } };
              } | null;
            };
            const disclosure = state.executionDisclosure;
            if (!disclosure) return;
            observations.push({
              recipient: disclosure.recipient,
              messages: disclosure.request.messages,
              model: disclosure.request.config.model,
              calls: providerCalls,
              raw: JSON.stringify(disclosure),
            });
            seen.push(disclosure.identity);
            if (decision === "cancel")
              void call(session, "execution.cancel", { identity: proposal.identity });
            else if (decision === "deny" || (decision === "allow" && seen.length > 1))
              void call(session, "execution.disclosure.deny", { identity: disclosure.identity });
            else if (decision === "allow")
              void call(session, "execution.disclosure.allow", { identity: disclosure.identity });
          });
          const run = await call(session, "execution.run", { identity: proposal.identity });
          if (decision === "expire") {
            expect(run.state.execution).toMatchObject({
              result: { workspaceRoot: null },
              diffAvailable: true,
            });
            expect(
              await call(session, "report.reveal", {
                identity: run.state.execution.result!.identity,
                allowFullCandidateDiff: true,
              }),
            ).toMatchObject({
              ok: true,
              state: { execution: { result: { report: { diff: expect.any(String) } } } },
            });
          }
          unsubscribe();
          expect(seen.length).toBeGreaterThan(0);
          if (decision === "allow") expect(seen).toHaveLength(2);
          for (const [index, observed] of observations.entries()) {
            expect(observed.recipient).toContain("127.0.0.1");
            expect(observed.messages.length).toBeGreaterThan(0);
            expect(observed.model).toBe("local-model");
            expect(observed.raw).not.toContain("execution-secret");
            expect(observed.calls).toBe(baseline + (decision === "allow" ? index : 0));
          }
          expect(providerCalls - baseline).toBe(decision === "allow" ? 1 : 0);
          expect(
            (await call(session, "execution.disclosure.allow", { identity: seen[0] })).ok,
          ).toBe(false);
        } finally {
          await session.close();
          await rm(root, { recursive: true, force: true });
        }
      }
    } finally {
      server.stop(true);
    }
  }, 60000);

  test("discovers dirty/untracked files, excludes before review, and revokes a separate execution decision", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-session-"));
    const session = new SessionRouter();
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(root, "note.txt"), "base");
      git("add", "note.txt");
      git("commit", "-m", "base");
      await writeFile(join(root, "note.txt"), "dirty");
      await writeFile(join(root, "secret.txt"), "private");
      const discovery = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: "secret.txt", reason: "private" }],
      });
      expect(discovery.ok).toBe(true);
      const workspace = (
        session.snapshot() as {
          workspace: {
            identity: string;
            candidates: { path: string; origin: string; status: string }[];
          };
        }
      ).workspace;
      expect(workspace.candidates.find((item) => item.path === "note.txt")?.origin).toBe(
        "modified",
      );
      expect(workspace.candidates.find((item) => item.path === "secret.txt")?.status).toBe(
        "excluded",
      );
      const plan = await createPlan(session);
      await call(session, "planning.confirm", {
        identity: plan.plan!.identity,
        revision: plan.plan!.revision,
      });
      const proposalInput = offlineProposal(plan.plan!, workspace.identity);
      const invalidProposal = await call(session, "execution.propose", {
        ...proposalInput,
        permission: { ...proposalInput.permission, planRevision: plan.plan!.revision + 1 },
      });
      expect(invalidProposal.ok).toBe(false);
      expect(invalidProposal.state.execution.proposal).toBeNull();
      const proposal = await call(session, "execution.propose", proposalInput);
      expect(proposal.ok).toBe(true);
      const proposed = proposal.state.execution.proposal as { identity: string };
      expect((await call(session, "execution.run", { identity: proposed.identity })).ok).toBe(
        false,
      );
      expect(
        (
          await call(session, "execution.authorize", {
            identity: proposed.identity,
            decisionRef: "user-approved",
          })
        ).state.execution.status,
      ).toBe("authorized");
      const reconfigured = await call(session, "model.configure", {
        endpoint: "http://127.0.0.1:1234/v1",
        model: "new-model",
        apiKey: "execution-replacement-key",
      });
      expect(reconfigured.ok).toBe(true);
      expect(reconfigured.state.execution.status).toBe("idle");
      expect(reconfigured.state.execution.proposal).toBeNull();
      expect(reconfigured.state.plan?.eligible).toBe(false);
      expect((await call(session, "execution.run", { identity: proposed.identity })).ok).toBe(
        false,
      );
      expect(reconfigured.state.workspace).toBeNull();
      const rediscovered = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: "secret.txt", reason: "private" }],
      });
      expect(rediscovered.ok).toBe(true);
      proposalInput.permission.workspaceIdentity = rediscovered.state.workspace!.identity;
      const restored = await createPlan(session, rediscovered.state.workspace!.identity);
      await call(session, "planning.confirm", {
        identity: restored.plan!.identity,
        revision: restored.plan!.revision,
      });
      proposalInput.permission.planIdentity = restored.plan!.identity;
      proposalInput.permission.planRevision = restored.plan!.revision;
      const restoredProposal = await call(session, "execution.propose", proposalInput);
      const restoredIdentity = restoredProposal.state.execution.proposal as { identity: string };
      expect(
        (
          await call(session, "execution.authorize", {
            identity: restoredIdentity.identity,
            decisionRef: "restored-approval",
          })
        ).ok,
      ).toBe(true);
      const cancelled = await call(session, "execution.cancel", {
        identity: restoredIdentity.identity,
      });
      expect(cancelled.state.execution.status).toBe("cancelled");
      const repeated = await call(session, "execution.cancel", {
        identity: restoredIdentity.identity,
      });
      expect(repeated).toMatchObject({ ok: false, state: { sequence: cancelled.state.sequence } });
      expect(
        (await call(session, "execution.run", { identity: restoredIdentity.identity })).ok,
      ).toBe(false);
      const second = await call(session, "execution.propose", proposalInput);
      const nextProposal = second.state.execution.proposal as { identity: string };
      expect(
        (
          await call(session, "execution.authorize", {
            identity: nextProposal.identity,
            decisionRef: "second-approval",
          })
        ).ok,
      ).toBe(true);
      for (const action of ["execution.run", "execution.cancel"]) {
        for (const stale of [{ identity: restoredIdentity.identity }, {}]) {
          expect(await call(session, action, stale)).toMatchObject({
            ok: false,
            error: { message: "Permission identity mismatch" },
            state: {
              execution: { status: "authorized", proposal: { identity: nextProposal.identity } },
            },
          });
        }
      }
      const revision = await call(session, "planning.preview", {
        ...planRef(restored.plan!),
        instructions: "Keep the edit limited to the note",
      });
      expect(revision.ok).toBe(true);
      const grant = approvalFor(revision.state.disclosure!.identity);
      expect((await call(session, "planning.authorize", grant)).ok).toBe(true);
      const revised = await call(session, "planning.generate", grant);
      expect(revised).toMatchObject({
        ok: true,
        state: {
          workspace: { identity: rediscovered.state.workspace!.identity },
          plan: { revision: restored.plan!.revision + 1, status: "draft", eligible: false },
          execution: { status: "idle", proposal: null },
        },
      });
      expect((await call(session, "execution.run", { identity: nextProposal.identity })).ok).toBe(
        false,
      );
      proposalInput.permission.planIdentity = revised.state.plan!.identity;
      proposalInput.permission.planRevision = revised.state.plan!.revision;
      expect((await call(session, "execution.propose", proposalInput)).ok).toBe(false);
      expect((await call(session, "planning.confirm", planRef(revised.state.plan!))).ok).toBe(true);
      const reproposed = await call(session, "execution.propose", proposalInput);
      expect(reproposed.ok).toBe(true);
      const { identity: fresh } = reproposed.state.execution.proposal as { identity: string };
      expect((await call(session, "execution.run", { identity: fresh })).ok).toBe(false);
      expect(
        (
          await call(session, "execution.authorize", {
            identity: fresh,
            decisionRef: "revised-approval",
          })
        ).ok,
      ).toBe(true);
      type CompletedState = {
        sequence: number;
        execution: {
          status: string;
          result: {
            identity: string;
            workspaceRoot: string | null;
            report: { checks: string };
            evidence: unknown;
            usage: unknown;
          };
        };
      };
      let terminalSnapshot: CompletedState | undefined;
      session.subscribe((event) => {
        if (event && typeof event === "object" && "stage" in event && event.stage === "terminal")
          terminalSnapshot = session.snapshot() as CompletedState;
      });
      const completed = await call(session, "execution.run", { identity: fresh });
      const final = completed.state as unknown as CompletedState;
      expect(final.execution.status).toBe("completed");
      expect(
        final.execution.result.report.checks,
        JSON.stringify({
          evidence: final.execution.result.evidence,
          usage: final.execution.result.usage,
        }),
      ).toBe("complete");
      expect(terminalSnapshot?.sequence).toBe(final.sequence);
      expect(terminalSnapshot?.execution.result.report.checks).toBe("complete");
      expect(terminalSnapshot?.execution.status).toBe("completed");
      expect(final.execution.result.evidence).toMatchObject({
        checks: [{ spec: { id: "check" }, result: { status: "passed", exitCode: 0 } }],
      });
      const candidate = final.execution.result.workspaceRoot;
      if (!candidate) throw new Error("Completed execution did not return its private copy");
      expect(await readFile(join(candidate, "note.txt"), "utf8")).toBe(offline.replacement);
      const approvalA = { identity: final.execution.result.identity, allowFullCandidateDiff: true };
      expect(approvalA.identity).toEqual(expect.any(String));
      expect(await call(session, "report.reveal", approvalA)).toMatchObject({
        ok: true,
        state: {
          execution: {
            diffRevealed: true,
            result: {
              identity: approvalA.identity,
              report: { diff: expect.stringContaining(offline.replacement) },
            },
          },
        },
      });
      const refreshed = await call(session, "workspace.discover", {
        root,
        exclusions: [{ path: "secret.txt", reason: "private" }],
      });
      expect(refreshed.ok).toBe(true);
      expect(refreshed.state.execution).toMatchObject({
        result: null,
        diffAvailable: false,
        diffRevealed: false,
        previousResults: expect.arrayContaining([
          expect.objectContaining({
            identity: approvalA.identity,
            workspaceRoot: null,
            report: expect.objectContaining({ diff: expect.stringContaining(offline.replacement) }),
          }),
        ]),
      });
      expect(await call(session, "report.reveal", approvalA)).toMatchObject({
        ok: false,
        state: { sequence: refreshed.state.sequence, execution: { result: null } },
      });
      expect(existsSync(candidate)).toBe(false);
      expect(await readFile(join(root, "note.txt"), "utf8")).toBe("dirty");
      const refreshedWorkspace = (session.snapshot() as { workspace: { identity: string } })
        .workspace;
      const refreshedPlan = await createPlan(session);
      if (!refreshedPlan.plan) throw new Error("missing refreshed plan");
      await call(session, "planning.confirm", {
        identity: refreshedPlan.plan.identity,
        revision: refreshedPlan.plan.revision,
      });
      const stoppedProposal = await call(session, "execution.propose", {
        ...proposalInput,
        permission: {
          ...proposalInput.permission,
          planIdentity: refreshedPlan.plan.identity,
          planRevision: refreshedPlan.plan.revision,
          workspaceIdentity: refreshedWorkspace.identity,
          expiresAt: Date.now() + 30000,
        },
      });
      const stopIdentity = stoppedProposal.state.execution.proposal as { identity: string };
      expect(
        (
          await call(session, "execution.authorize", {
            identity: stopIdentity.identity,
            decisionRef: "stop-after-check",
          })
        ).ok,
      ).toBe(true);
      const unsubscribe = session.subscribe((event) => {
        if (
          event &&
          typeof event === "object" &&
          "stage" in event &&
          "status" in event &&
          event.stage === "check" &&
          event.status === "passed"
        )
          void call(session, "execution.cancel", { identity: stopIdentity.identity });
      });
      const stopped = (await call(session, "execution.run", { identity: stopIdentity.identity }))
        .state as unknown as CompletedState;
      unsubscribe();
      expect(stopped.execution.status).toBe("cancelled");
      expect(stopped.execution.result.report.checks).toBe("complete");
      const identityB = stopped.execution.result.identity;
      expect(identityB).not.toBe(approvalA.identity);
      for (const rejected of [
        approvalA,
        { allowFullCandidateDiff: true },
        { identity: identityB },
        { identity: identityB, allowFullCandidateDiff: false },
      ]) {
        expect((await call(session, "report.reveal", rejected)).ok).toBe(false);
        expect(session.snapshot()).toMatchObject({
          sequence: stopped.sequence,
          execution: {
            diffAvailable: true,
            diffRevealed: false,
            result: { identity: identityB, report: { diff: null } },
          },
        });
      }
      expect(
        await call(session, "report.reveal", { identity: identityB, allowFullCandidateDiff: true }),
      ).toMatchObject({
        ok: true,
        state: {
          execution: {
            diffRevealed: true,
            result: {
              identity: identityB,
              report: { diff: expect.stringContaining(offline.replacement) },
            },
          },
        },
      });
      await session.close();
      for (const candidate of [
        final.execution.result.workspaceRoot,
        stopped.execution.result.workspaceRoot,
      ])
        if (candidate) expect(await Bun.file(join(candidate, "note.txt")).exists()).toBe(false);
      expect(await readFile(join(root, "note.txt"), "utf8")).toBe("dirty");
      expect(await readFile(join(root, "secret.txt"), "utf8")).toBe("private");
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 240000);
});

test("planning from a pull request binds the actual verified source without sending it to the model", async () => {
  const originalFetch = globalThis.fetch;
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const merge = "c".repeat(40);
  const blob = (content: string) => {
    const bytes = Buffer.from(content);
    return {
      sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      size: bytes.length,
      encoding: "base64",
      content: bytes.toString("base64"),
    };
  };
  const old = blob("export const value = 0;\n");
  const current = blob("export const value = 1;\n");
  const pull = {
    title: "Change",
    body: "",
    base: { sha: base, repo: { full_name: "up/project" } },
    head: { sha: head, repo: { full_name: "up/project" } },
  };
  const tree = (item: typeof old) => ({
    tree: [{ path: "a.ts", type: "blob", mode: "100644", sha: item.sha, size: item.size }],
    truncated: false,
  });
  const routes: Record<string, unknown> = {
    "/repos/up/project/pulls/3": pull,
    [`/repos/up/project/compare/${base}...${head}`]: { merge_base_commit: { sha: merge } },
    [`/repos/up/project/git/trees/${merge}?recursive=1`]: tree(old),
    [`/repos/up/project/git/trees/${head}?recursive=1`]: tree(current),
    [`/repos/up/project/git/blobs/${old.sha}`]: old,
    [`/repos/up/project/git/blobs/${current.sha}`]: current,
    "/repos/up/project/issues/3/comments?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/reviews?per_page=100&page=1": [],
    "/repos/up/project/pulls/3/comments?per_page=100&page=1": [],
  };
  let requests = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== "https://api.github.com") {
      requests++;
      throw new Error("Unexpected model request");
    }
    const route = routes[url.pathname + url.search];
    return Response.json(route ?? { message: "not found" }, {
      status: route === undefined ? 404 : 200,
    });
  }) as typeof globalThis.fetch;
  const session = new SessionRouter({
    configuredModel: { endpoint: "http://127.0.0.1:1/v1", config: { model: "test" } },
  });
  try {
    await call(session, "model.configured", {});
    const created = await call(session, "planning.fromPullRequest", {
      id: "pull-plan",
      text: "请根据 PR 制定计划",
      url: "https://github.com/up/project/pull/3",
    });
    expect(created.ok).toBe(true);
    const preview = await call(session, "planning.preview", {
      identity: created.state.planningSessionIdentity,
    });
    const source = preview.state.disclosure?.request.sources.find(
      (item) => item.id === "pull-request",
    );
    expect(source?.locator).toBe("https://github.com/up/project/pull/3");
    expect(source?.version).toMatch(/^sha256:/);
    expect(source?.content).toContain("export const value = 1;");
    expect(source?.content).toContain("export const value = 0;");
    expect(preview.state.disclosure?.request.sources.some((item) => item.id === "evaluation")).toBe(
      false,
    );
    expect(preview.state.disclosure?.authorized).toBe(false);
    expect(requests).toBe(0);
    delete routes["/repos/up/project/pulls/3"];
    const failed = await call(session, "planning.fromPullRequest", {
      id: "failed",
      text: "另一个计划",
      url: "https://github.com/up/project/pull/3",
    });
    expect(failed.ok).toBe(false);
    expect(failed.state.disclosure).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
