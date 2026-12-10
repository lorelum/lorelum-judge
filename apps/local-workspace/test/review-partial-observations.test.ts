import { expect, test } from "bun:test";
import { readObservations } from "../src/reading-observations.js";
import { SessionRouter } from "../src/session.js";
import { call, nextState, selectedModel } from "./session-fixtures.js";

test("rejected report entries yield only assessed observations and cannot authorize suggestions or planning", async () => {
  let summaryFault:
    | "unknown-problem"
    | "last-evidence"
    | "all-evidence"
    | "missing-severity"
    | undefined;
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { messages: { role: string; content: string }[] };
      requests++;
      const user = body.messages.find((message) => message.role === "user")?.content ?? "";
      let response: unknown;
      if (body.messages[0]?.content.includes("You prepare")) {
        response = {
          task: "inspect",
          focus: [],
          standards:
            summaryFault === "unknown-problem" ? ["behavior", "performance"] : ["behavior"],
          requirements: [],
          excluded: ["boundaries", "security", "concurrency", "performance", "maintenance"]
            .filter((id) => summaryFault !== "unknown-problem" || id !== "performance")
            .map((id) => ({
              id,
              reason: "This test examines only visible behavior.",
            })),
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
            rationale:
              summaryFault === "unknown-problem" && entry[1] !== criterion
                ? "Independent-looking rationale relies on p1 和 p2 的结论。"
                : summaryFault === "unknown-problem"
                  ? "Returning the original array also exposes mutations to the caller."
                  : "The visible function returns its input.",
          })),
          summary: [
            ...(summaryFault === "last-evidence" || summaryFault === "all-evidence"
              ? Array.from({ length: 5 }, (_, i) => ({
                  text: `Independent observation ${i + 1}.`,
                  criterionIds: [criterion],
                  problemIds: [],
                  evidenceIds: [summaryFault === "all-evidence" ? "never-shown" : item.id],
                }))
              : []),
            {
              text:
                summaryFault === "unknown-problem"
                  ? "Withhold this paragraph. Consider exposing a bounded page of results."
                  : summaryFault
                    ? "Withhold this paragraph."
                    : "The function returns all items.",
              criterionIds: [criterion],
              problemIds: ["limit"],
              evidenceIds: [
                summaryFault === "last-evidence" || summaryFault === "all-evidence"
                  ? "never-shown"
                  : item.id,
              ],
            },
            ...(summaryFault === "unknown-problem"
              ? [
                  {
                    text: "The shared validator trims input.",
                    criterionIds: [criterion],
                    problemIds: [],
                    evidenceIds: [item.id],
                  },
                  {
                    text: "This rejected paragraph must not reach the reader.",
                    criterionIds: [criterion],
                    problemIds: ["bad-finding"],
                    evidenceIds: [item.id],
                  },
                  {
                    text: "Even without a structured link, bad-finding is a regression.",
                    criterionIds: [criterion],
                    problemIds: [],
                    evidenceIds: [item.id],
                  },
                ]
              : []),
          ],
          problems: [
            {
              id: "limit",
              criterionId: criterion,
              title: "Unbounded result",
              ...(summaryFault === "missing-severity" ? {} : { severity: "medium" }),
              condition: "Large input",
              impact: "Large output",
              rationale: "The array is returned directly.",
              evidenceIds: [item.id],
              locations: [{ itemId: item.id, startLine: item.startLine, endLine: item.startLine }],
              attribution: "not_applicable",
            },
            ...(summaryFault === "unknown-problem"
              ? [
                  {
                    id: "bad-finding",
                    criterionId: criterion,
                    title: "Unverified regression claim",
                    severity: "high",
                    condition: "Unseen condition",
                    impact: "Unseen impact",
                    rationale: "Unseen rationale",
                    evidenceIds: [item.id],
                    locations: [
                      { itemId: item.id, startLine: item.startLine, endLine: item.startLine },
                    ],
                    attribution: "introduced",
                  },
                ]
              : []),
          ],
          pending: [
            {
              id: "pending-1",
              criterionId: criterion,
              question:
                summaryFault === "unknown-problem"
                  ? "Does a production caller pass unbounded input?"
                  : "What is the intended limit?",
              reason:
                summaryFault === "unknown-problem"
                  ? "The caller's input guard has not been read."
                  : "The target does not specify one.",
              evidenceIds: [item.id],
            },
          ],
          followUps: [],
        };
      } else throw new Error("Unexpected suggestion request");
      return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
    },
  });
  const session = new SessionRouter({
    configuredModel: {
      endpoint: `http://127.0.0.1:${server.port}/v1`,
      config: { model: "review-model" },
    },
  });
  try {
    const selectionId = selectedModel(
      (await call(session, "model.configured", {})).state,
    ).selectionId;
    const target = { kind: "snippet" as const, text: "function list(items) { return items; }" };
    const next = async () =>
      (await nextState(session, (s) => s.evaluation?.status !== "running")).reviewTurns.at(-1)!;
    await call(session, "evaluation.start", { selectionId, target });
    const previous = (await next()).evaluation!;
    expect(previous.identity).toBeTruthy();
    const planRef = {
      evaluationId: previous.report!.id,
      sourceIdentity: previous.report!.sourceIdentity,
    };
    // Keep independent material when a regression lacks before/after evidence
    // and a summary paragraph consequently references a rejected finding.
    summaryFault = "unknown-problem";
    const retry = await call(session, "evaluation.start", {
      selectionId,
      target,
      includeSuggestions: true,
    });
    expect(retry.ok).toBe(true);
    const invalid = await next();
    expect(invalid.trace).toMatchObject({
      stage: "validation",
      status: "failed",
      failureCode: "report_mismatch",
      validationPath: "$.problems[1].attribution",
    });
    expect(invalid.evaluation).toMatchObject({
      status: "failed",
      report: null,
      text: null,
      identity: null,
    });
    expect(invalid.evaluation!.issues).toContainEqual(
      expect.objectContaining({
        code: "report_mismatch",
        message: "summary references unknown problem",
      }),
    );
    expect(invalid.suggestions).toMatchObject({
      status: "failed",
      report: null,
      text: null,
      issues: [{ code: "evaluation_unusable" }],
    });
    expect(JSON.stringify(invalid)).not.toContain("Withhold this paragraph.");
    expect(invalid.evaluation!.issues).toContainEqual(
      expect.objectContaining({ path: "$.problems[1].attribution" }),
    );
    expect(invalid.evaluation!.issues).toContainEqual(
      expect.objectContaining({ path: "$.summary[2]" }),
    );
    const reading = readObservations(
      invalid.evaluation!.observations ?? [],
      invalid.evaluation!.issues,
    );
    expect(reading.split("\n\n")[0]).toContain("建议补审");
    expect(reading).toContain("审查方还需核实\n• Does a production caller pass unbounded input?");
    expect(reading).toContain("条件或依据仍待核实\n• Unbounded result");
    expect(reading).toContain("其他局部观察\n• The shared validator trims input.");
    expect(reading).toContain("Consider exposing a bounded page of results.");
    expect(reading).toContain(
      "需要关注\n• Returning the original array also exposes mutations to the caller.",
    );
    expect(reading).not.toMatch(/未采纳|未通过校验|第 [23] [条段]/);
    expect(reading).not.toMatch(
      /report_mismatch|\$\.|Unverified regression claim|This rejected paragraph/,
    );
    expect(JSON.stringify(invalid)).not.toContain("Unverified regression claim");
    expect(JSON.stringify(invalid.evaluation!.observations)).not.toMatch(
      /Independent-looking rationale|without a structured link/,
    );
    const staleSuggestions = await call(session, "suggestions.start", {
      selectionId,
      evaluationIdentity: previous.identity!,
    });
    expect(staleSuggestions.error?.message).toBe("A usable evaluation is required for suggestions");
    const plan = await call(session, "planning.fromEvaluation", {
      id: "stale-review",
      text: "Fix the reported issues",
      ...planRef,
    });
    expect(plan.error?.message).toBe("A usable evaluation is required for planning");
    expect(requests).toBe(4);

    // Exercise the real evaluator and protocol assessment, not a hand-filtered result.
    for (const fault of ["last-evidence", "all-evidence"] as const) {
      summaryFault = fault;
      const started = await call(session, "evaluation.start", {
        selectionId,
        target,
        includeSuggestions: true,
      });
      expect(started.ok).toBe(true);
      const { evaluation, suggestions } = await next();
      expect(evaluation).toMatchObject({
        status: "partial",
        report: null,
        text: null,
        identity: null,
      });
      expect(evaluation!.issues).toContainEqual(
        expect.objectContaining({ code: "report_mismatch", path: "$.summary[5].evidenceIds" }),
      );
      expect(suggestions!.status).toBe("failed");
      const observations = evaluation!.observations ?? [];
      const body = readObservations(observations, evaluation!.issues);
      expect(body).toContain("这是部分评价");
      expect(body).toContain("Unbounded result");
      expect(body).not.toMatch(/Withhold this paragraph|never-shown|report_mismatch/);
      expect(JSON.stringify(evaluation)).not.toMatch(/Withhold this paragraph|rawResult/);
      if (fault === "last-evidence") {
        expect(
          observations
            .map((entry) => entry.text)
            .filter((text) => text.startsWith("Independent observation")),
        ).toEqual(Array.from({ length: 5 }, (_, i) => `Independent observation ${i + 1}.`));
        expect(observations[0]?.citations[0]?.evidenceId).toBeTruthy();
      } else expect(body).not.toContain("Independent observation");
      expect(
        (
          await call(session, "suggestions.start", {
            selectionId,
            evaluationIdentity: previous.identity!,
          })
        ).ok,
      ).toBe(false);
      expect(
        (
          await call(session, "planning.fromEvaluation", {
            id: "partial",
            text: "Fix this",
            ...planRef,
          })
        ).ok,
      ).toBe(false);
    }
    expect(requests).toBe(8);
    summaryFault = "missing-severity";
    await call(session, "evaluation.start", { selectionId, target });
    const final = await next();
    const { evaluation } = final;
    expect(final.trace).toMatchObject({
      stage: "validation",
      failureCode: "schema",
      validationPath: "$.problems[0].severity",
    });
    const notes = evaluation!.observations?.map((entry) => entry.text) ?? [];
    expect(evaluation!.identity).toBeNull();
    expect(notes).toContain("The visible function returns its input.");
    expect(notes.join("\n")).not.toMatch(/Unbounded result|Withhold this paragraph/);
  } finally {
    await session.close();
    server.stop(true);
  }
});

test("a historical partial keeps one migration question and the missing material, not the verifier's checklist", () => {
  const migration = { evidenceId: "new-sql", location: "migrations/0002.sql（修改后）" };
  const metadata = { evidenceId: "new-meta", location: "index/metadata.ts（修改后）" };
  const question = "旧库的索引版本号是否低于 3，从而使迁移后的旧索引被判为 incompatible 并重建？";
  const why =
    "迁移只删除并重建语义向量表，不改元数据表；若旧版本号已是 3 且服务只信任元数据，空索引可能仍为 ready。";
  const body = readObservations(
    [
      {
        kind: "note",
        text: "已读范围内没有确认会直接导致正常使用失败的问题；但迁移重建语义向量表后，旧库是否会自动判为需重建仍取决于旧版本常量和读取/服务分支，这是合并前最需要核实的点。",
        citations: [metadata, migration],
      },
      { kind: "question", text: `${question}\n${why}`, citations: [migration, metadata] },
      {
        kind: "question",
        text: "写入端已生成 full/task-card/body，最终重建迁移与读取类型校验也使用同一组值；但迁移删除向量表后，旧库是否因索引版本号或行数校验而重建，取决于未展示的旧版本常量和消费端，无法判定空索引是否会被当成 ready。",
        citations: [metadata, migration],
      },
      {
        kind: "note",
        text: "已读路径未显示越权或敏感信息泄漏。迁移后的数据一致性未决在 behavior 项，不重复计为安全缺陷。缓存根路径的绝对路径校验未在已读范围，另行列为待核。",
        citations: [metadata],
      },
      {
        kind: "note",
        text: "批量嵌入显式按批顺序 await，未发现共享状态交错。",
        citations: [migration],
      },
      {
        kind: "question",
        text: "需要作者决定：是否还要支持中间发布版本？\n发布约定没有记录。",
        citations: [],
      },
      {
        kind: "concern",
        text: "逐行将 practiceId 载入内存后再计数，大库的峰值内存需要测量。",
        citations: [metadata],
      },
    ],
    [{ code: "report_mismatch", path: "$.pending[1].read", message: "verifier detail" }],
  );
  expect(body.split("\n\n")[0]).not.toContain(question);
  expect(body).toContain(`${question}\n${why}`);
  expect(body.match(/空索引/g)).toHaveLength(1);
  expect(body.match(/依据：/g)).toHaveLength(2);
  expect(body).toContain("缺失的审查材料\n未见旧版本常量和消费端。");
  expect(body).toContain("需要作者决定\n• 是否还要支持中间发布版本？");
  expect(body).toContain("逐行将 practiceId 载入内存");
  expect(body).toContain("已静态查看");
  expect(body).not.toMatch(
    /写入端已生成|读取\/服务分支|另行列为|behavior 项|缓存根路径|未采纳|verifier detail|未发现共享状态/,
  );
});

test("separate pending facts and an adverse verdict on the same source retain their citations and scope", () => {
  const citations = ["new", "old", "context"].map((side) => ({
    evidenceId: side,
    location:
      side === "new"
        ? "cache.ts:91（修改后）"
        : side === "old"
          ? "cache.ts:17（修改前）"
          : "types.ts",
  }));
  const body = readObservations(
    [
      {
        origin: "pending",
        kind: "question",
        text: "A cache read can race with prune: is the lease held?\nThe consumer was not shown.",
        citations,
      },
      {
        origin: "pending",
        kind: "question",
        text: "A cache read can race with migration: is the schema version pinned?\nThe version guard was not shown.",
        citations,
      },
      {
        kind: "question",
        text: "A cache read can race with prune: can the compactor delete a row twice?",
        citations,
      },
      {
        origin: "verdict",
        kind: "concern",
        text: "A cache read allocates all row IDs before it counts them.",
        citations,
      },
    ],
    null,
    "材料范围：cache.ts（修改后）未展示第 92–146 行。",
  );
  expect(body).toContain("is the lease held?");
  expect(body).toContain("is the schema version pinned?");
  expect(body).toContain("can the compactor delete a row twice?");
  expect(body).toContain("allocates all row IDs");
  expect(body).toContain("cache.ts:91（修改后）；cache.ts:17（修改前）");
  expect(body).not.toContain("types.ts");
  expect(body).toContain("缺失的审查材料\ncache.ts（修改后）未展示第 92–146 行。");
});
