import { expect, test } from "bun:test";
import { observationText } from "../src/reading-observation-brief.js";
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
    const observation = readObservations(
      invalid.evaluation!.observations ?? [],
      invalid.evaluation!.issues,
    );
    const reading = typeof observation === "string" ? observation : observationText(observation);
    expect(reading.split("\n\n")[0]).toContain("这是部分评价。");
    expect(reading).toContain("审查方还需核实\n• Does a production caller pass unbounded input?");
    expect(reading).toContain("已定位的问题（限于所列条件和材料）\n• Unbounded result");
    expect(reading).toContain("审查观察\n• The shared validator trims input.");
    expect(reading).toContain(
      "需要关注的评价项\n• Returning the original array also exposes mutations to the caller.",
    );
    expect(reading).not.toContain("Withhold this paragraph.");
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
      const observation = readObservations(observations, evaluation!.issues);
      const body = typeof observation === "string" ? observation : observationText(observation);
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
