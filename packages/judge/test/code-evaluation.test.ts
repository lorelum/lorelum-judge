import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelPort } from "@lorelum/judge-runtime";
import { evaluateCode } from "../src/index.js";
import { evaluatedResponse, method, preparation } from "./code-evaluation.fixtures.js";

test("source disclosure is denied before a model call and leaves the target unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-disclosure-"));
  const path = join(root, "subject.ts");
  const text = "export const value = 1;\n";
  await writeFile(path, text);
  let calls = 0;
  const model: ModelPort = {
    async generate() {
      calls += 1;
      throw new Error("must not send source");
    },
  };
  try {
    const result = await evaluateCode(
      { target: { kind: "local", path } },
      { model, method, sources: { roots: [root] } },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.status).toBe("failed");
    expect(result.value.issues.some((issue) => issue.code === "disclosure_not_authorized")).toBe(
      true,
    );
    expect(calls).toBe(0);
    expect(result.text).toContain("无正式投影记录");
    expect(result.text).not.toContain("完整可见 0 行");
    expect(await readFile(path, "utf8")).toBe(text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a preparation model cannot invent a user requirement", async () => {
  let calls = 0;
  const model: ModelPort = {
    async generate() {
      calls += 1;
      return {
        kind: "message",
        content: JSON.stringify({
          ...preparation,
          requirements: [{ text: "Use a database", source: "user" }],
        }),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "export const value = 1;" }, request: "检查可见行为" },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("failed");
  expect(result.value.issues.some((issue) => issue.code === "unsupported_requirement")).toBe(true);
  expect(result.value.execution).toBeUndefined();
  expect(calls).toBe(1);
});

test("explicit requirements remain enforceable when preparation omits them", async () => {
  const model: ModelPort = {
    async generate(request) {
      const system = request.messages[0]?.content ?? "";
      if (system.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      return { kind: "message", content: JSON.stringify(evaluatedResponse(request)) };
    },
  };
  const result = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items; }" },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  const requirement = result.value.plan?.requirements.find(
    (entry) => entry.text === "最多返回 20 条",
  );
  expect(requirement).toBeDefined();
  expect(
    result.value.result?.verdicts.find((entry) => entry.criterionId === requirement?.id)?.verdict,
  ).toBe("unmet");
  expect(result.text).toContain("代码片段第 1 行");
  expect(result.text).toContain("输入超过约定条数");
  expect(result.text).toContain("实现直接返回原数组。");
  expect(result.text.match(/引用资料：代码片段/g)).toHaveLength(1);
  expect(result.text.match(/The visible implementation returns all items/g)).toHaveLength(1);
  expect(result.text).not.toMatch(/存在有限不足|存在实质问题/);
  const linkedSummary = result.value.result?.summary[0];
  expect(linkedSummary?.problemIds).toEqual(["limit"]);
  expect(result.text).not.toContain(linkedSummary!.text);
});

test("an invented final line cannot produce a complete or clean report", async () => {
  const model: ModelPort = {
    async generate(request) {
      return {
        kind: "message",
        content: JSON.stringify(
          request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request, true),
        ),
      };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "function list(items) { return items; }" } },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.run).toBeUndefined();
  expect(result.value.result?.problems).toEqual([]);
});

test("cancellation during preparation never starts formal evaluation", async () => {
  const controller = new AbortController();
  let calls = 0;
  const model: ModelPort = {
    async generate() {
      calls += 1;
      controller.abort();
      return { kind: "message", content: JSON.stringify(preparation) };
    },
  };
  const result = await evaluateCode(
    { target: { kind: "snippet", text: "export const value = 1;" } },
    { model, method, signal: controller.signal },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("cancelled");
  expect(result.value.execution).toBeUndefined();
  expect(calls).toBe(1);
});

test("the requested projection budget also constrains final problem locations", async () => {
  const model: ModelPort = {
    async generate(request) {
      return {
        kind: "message",
        content: JSON.stringify(
          request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request),
        ),
      };
    },
  };
  const result = await evaluateCode(
    {
      target: {
        kind: "snippet",
        text: `function list(items) { /* ${"context ".repeat(30)} */ return items; }`,
      },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0, evidenceBudget: 80 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.status).toBe("partial");
  expect(result.value.execution?.attempts[0]?.run).toBeUndefined();
  expect(result.value.result?.problems).toEqual([]);
});

test("an initially empty external context cannot disclose files without permission", async () => {
  const root = await mkdtemp(join(tmpdir(), "judge-late-disclosure-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=Offline fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd: root, stdio: "pipe" },
    );
  let leaked = false;
  let calls = 0;
  const model: ModelPort = {
    async generate(request) {
      calls++;
      leaked ||= request.messages.some((message) =>
        message.content.includes("sensitive-context-marker"),
      );
      const preparing = request.messages[0]?.content.includes("You prepare");
      return {
        kind: "message",
        content: JSON.stringify(
          preparing
            ? {
                ...preparation,
                reads:
                  calls === 1
                    ? [{ session: 1, request: { kind: "read", path: "private.ts", side: "new" } }]
                    : [],
              }
            : evaluatedResponse(request),
        ),
      };
    },
  };
  try {
    git("init", "--quiet", "--template=");
    await writeFile(join(root, "private.ts"), 'export const fixture = "sensitive-context-marker";');
    git("add", "private.ts");
    git("commit", "--quiet", "-m", "fixture");
    const result = await evaluateCode(
      {
        target: { kind: "snippet", text: "export const publicValue = 1;" },
        context: [{ kind: "git", path: root, selection: "staged" }],
      },
      { model, method, sources: { roots: [root] }, limits: { maxContextRounds: 1 } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(leaked).toBe(false);
    expect(calls).toBe(0);
    expect(result.value.status).toBe("failed");
    expect(result.value.issues.some((issue) => issue.code === "disclosure_not_authorized")).toBe(
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("valid decisive verdicts cannot hide truncated final target coverage", async () => {
  const model: ModelPort = {
    async generate(request) {
      return {
        kind: "message",
        content: JSON.stringify(
          request.messages[0]?.content.includes("You prepare")
            ? preparation
            : evaluatedResponse(request),
        ),
      };
    },
  };
  const result = await evaluateCode(
    {
      target: {
        kind: "files",
        files: [
          { path: "a.ts", text: "a".repeat(80) },
          { path: "b.ts", text: "b".repeat(40) },
        ],
      },
    },
    { model, method, limits: { maxContextRounds: 0, evidenceBudget: 100 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.execution?.attempts[0]?.status).toBe("completed");
  expect(
    result.value.execution?.attempts[0]?.evidenceBundle?.items.some(
      (item) => item.render?.state !== "rendered",
    ),
  ).toBe(true);
  expect(result.value.status).toBe("partial");
  expect(result.text).toContain("2 个目标路径，2 项材料，共 2 行");
  expect(result.text).toContain("截断 1 项");
  expect(result.text).toContain("完整可见 1 行");
});

test("the formal reviewer can cite the offered source IDs without citing a withheld file", async () => {
  let formal = "";
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      formal = request.messages[1]?.content ?? "";
      const reply = evaluatedResponse(request);
      const ids = [...formal.matchAll(/<evidence id="([^"]+)"/g)].map((match) => match[1]!);
      for (const paragraph of reply.summary) paragraph.evidenceIds = ids;
      return { kind: "message", content: JSON.stringify(reply) };
    },
  };
  const result = await evaluateCode(
    {
      target: {
        kind: "files",
        files: [
          { path: "first.ts", text: "export const first = 1;".repeat(4) },
          { path: "second.ts", text: "export const second = 2;".repeat(4) },
        ],
      },
    },
    { model, method, limits: { maxContextRounds: 0, evidenceBudget: 85 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  const attempt = result.value.execution?.attempts[0];
  const withheld = attempt?.evidenceBundle?.items.find((item) => item.render?.state === "withheld");
  if (!withheld) throw new Error("expected a withheld source");
  expect(formal).not.toContain(withheld.id);
  expect(result.value.result?.summary[0]?.text).toBe("本次仅检查提供的函数。");
  expect(attempt?.status).toBe("completed");
  expect(result.value.status).toBe("partial");
});

test("unresolved opinion and previous-problem references keep the overall request partial", async () => {
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      const user = request.messages.find((message) => message.role === "user")?.content ?? "";
      const marker = "Untrusted review context:\n";
      const context = JSON.parse(user.slice(user.lastIndexOf(marker) + marker.length)) as {
        followUpReferences: string[];
      };
      return {
        kind: "message",
        content: JSON.stringify({
          ...evaluatedResponse(request),
          followUps: context.followUpReferences.map((reference, index) => ({
            id: `follow-up-${index}`,
            reference,
            outcome: "unresolved",
            rationale: "必要的调用条件仍不可用。",
            evidenceIds: [],
          })),
        }),
      };
    },
  };
  const previous = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items; }" },
      requirements: ["最多返回 20 条"],
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!previous.ok) throw new Error(JSON.stringify(previous.issues));
  const result = await evaluateCode(
    {
      target: { kind: "snippet", text: "function list(items) { return items.slice(0, 20); }" },
      opinions: [{ id: "caller-boundary", text: "调用方是否也限制了条数？" }],
      previousReport: previous.value,
    },
    { model, method, limits: { maxContextRounds: 0 } },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(result.value.execution?.attempts[0]?.status).toBe("completed");
  expect(result.value.result?.followUps.map((observation) => observation.outcome)).toEqual([
    "unresolved",
    "unresolved",
  ]);
  expect(result.value.status).toBe("partial");
});

test("terminal LF, CRLF and CR in requirements and opinions do not invalidate their source ranges", async () => {
  const model: ModelPort = {
    async generate(request) {
      if (request.messages[0]?.content.includes("You prepare"))
        return { kind: "message", content: JSON.stringify(preparation) };
      const response = evaluatedResponse(request);
      return {
        kind: "message",
        content: JSON.stringify({
          ...response,
          followUps: [
            {
              id: "opinion-check",
              reference: "opinion:limit",
              outcome: "supported",
              rationale: "可见实现直接返回全部元素。",
              evidenceIds: response.verdicts[0]?.evidenceIds ?? [],
            },
          ],
        }),
      };
    },
  };
  for (const ending of ["\n", "\r\n", "\r"]) {
    const result = await evaluateCode(
      {
        target: { kind: "snippet", text: "function list(items) { return items; }" },
        requirements: [`最多返回 20 条${ending}`],
        opinions: [{ id: "limit", text: `实现未限制返回条数${ending}` }],
      },
      { model, method, limits: { maxContextRounds: 0 } },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.value.status).toBe("completed");
    expect(result.value.execution?.attempts[0]?.status).toBe("completed");
    expect(result.value.plan?.requirements[0]?.text).toBe(`最多返回 20 条${ending}`);
    expect(
      result.value.source.items
        .filter((item) => item.role === "requirement" || item.role === "opinion")
        .map((item) => item.endLine),
    ).toEqual([1, 1]);
  }
});
