import { describe, expect, setSystemTime, test } from "bun:test";
import type { ProgramCheckerInput } from "@lorelum/judge";
import type { SandboxPort } from "@lorelum/judge-runtime";
import {
  composeEvidenceReport,
  type EvidenceLifecycleEvent,
  type EvidenceReviewInput,
  runEvidenceReview,
} from "../src/evidence-review.js";
import {
  workflowCandidateEvidenceId,
  workflowCheckEvidenceId,
  workflowEvidenceView,
} from "../src/index.js";
import { enforcedGate, gatePolicy } from "./calibration-fixture.js";

const firstCheckId = workflowCheckEvidenceId("test");

const definition = {
  schema: "lorelum.judge.measurement-definition/v2",
  id: "review",
  criteria: [
    {
      schema: "lorelum.judge.criterion/v1",
      id: "c1",
      kind: "contract",
      description: "check output",
      mandatory: true,
      source: { origin: "contract", ref: "AC-1" },
      anchors: [
        { verdict: "met", description: "satisfied" },
        { verdict: "unmet", description: "not satisfied" },
      ],
      evidence: [{ evidenceId: firstCheckId, role: "primary" }],
    },
  ],
  metadata: [{ criterionId: "c1", role: "decisive", covers: [], appliesTo: ["code"] }],
};
const check = {
  id: "test",
  version: "1",
  environmentIdentity: `sha256:${"a".repeat(64)}`,
  executable: "node",
  args: ["test.js"],
  cwd: ".",
  readPaths: ["."],
  timeoutMs: 1000,
  maxOutputBytes: 1000,
};
function input(sandbox: SandboxPort): EvidenceReviewInput {
  return {
    root: "/independent",
    candidateIdentity: "sha256:candidate",
    checks: [check],
    sandbox,
    signal: new AbortController().signal,
    authorize: () => {},
    review: {
      input: { definition, method: { kind: "program", checker: { id: "checker", version: "1" } } },
      ports: {
        checker: ({ evidence }) => ({
          verdicts: [
            {
              schema: "lorelum.judge.verdict/v1",
              criterionId: "c1",
              verdict: "met",
              evidenceIds: [evidence[0]!.id],
            },
          ],
        }),
      },
    },
  };
}

describe("independent evidence review", () => {
  test("rejects unknown check fields before any authorization or sandbox call", async () => {
    let calls = 0;
    const options = input({
      async run() {
        calls++;
        throw new Error("must not run");
      },
    });
    const malicious = { ...check, candidateIdentity: "sha256:forged", root: "/forged" };
    await expect(
      runEvidenceReview({
        ...options,
        checks: [malicious],
        authorize() {
          calls++;
        },
      }),
    ).rejects.toThrow("unknown approved check fields");
    expect(calls).toBe(0);
    const symbolField = { ...check, [Symbol("unexpected")]: true };
    await expect(runEvidenceReview({ ...options, checks: [symbolField] })).rejects.toThrow(
      "unknown approved check fields",
    );
    const getter = {
      ...check,
      get executable() {
        return "node";
      },
    };
    await expect(runEvidenceReview({ ...options, checks: [getter] })).rejects.toThrow(
      "unknown approved check fields",
    );
  });
  test("rejects a narrower read scope before requesting authorization", async () => {
    let calls = 0;
    const options = input({
      async run() {
        calls++;
        throw new Error("unexpected command");
      },
    });
    await expect(
      runEvidenceReview({
        ...options,
        checks: [{ ...check, readPaths: ["src"] }],
        authorize() {
          calls++;
        },
      }),
    ).rejects.toThrow("whole-candidate read access");
    expect(calls).toBe(0);
  });
  test("retains the candidate and approved command snapshot across asynchronous authorization", async () => {
    let seen: ProgramCheckerInput["evidence"] = [];
    const mutableCheck = { ...check, args: [...check.args], readPaths: [...check.readPaths] };
    const sandbox: SandboxPort = {
      async run(request) {
        expect(request.root).toBe("/independent");
        expect(request.args).toEqual(["test.js"]);
        expect(request.writablePaths).toEqual([]);
        return { status: "exited", exitCode: 0, stdout: "actual", stderr: "" };
      },
    };
    const options = input(sandbox);
    const mutable = {
      ...options,
      checks: [mutableCheck],
      authorize(stage: string) {
        if (stage === "before_check") {
          mutable.candidateIdentity = "sha256:forged";
          mutable.root = "/forged";
          mutableCheck.args[0] = "forged.js";
          mutableCheck.readPaths[0] = "forged";
        }
      },
      review: {
        ...options.review,
        ports: {
          checker: ({ evidence }: ProgramCheckerInput) => {
            seen = evidence;
            return {
              verdicts: [
                {
                  schema: "lorelum.judge.verdict/v1",
                  criterionId: "c1",
                  verdict: "met",
                  evidenceIds: [firstCheckId],
                },
              ],
            };
          },
        },
      },
    };
    const result = await runEvidenceReview(mutable);
    const material = workflowEvidenceView(seen).check("test");
    expect(material?.candidateIdentity).toBe("sha256:candidate");
    expect(material?.spec.args).toEqual(["test.js"]);
    expect(material?.spec.readPaths).toEqual(["."]);
    expect(result.candidateIdentity).toBe("sha256:candidate");
  });
  test("passes actual output and candidate identity to the real judge", async () => {
    const path = "src/résumé.txt";
    const content = `${"字".repeat(40_000)}e\u0301\u1100\u1161\r\n`;
    let seen: ProgramCheckerInput["evidence"] = [];
    const sandbox: SandboxPort = {
      async run(request) {
        expect(request.root).toBe("/independent");
        expect(request.writablePaths).toEqual([]);
        expect(request.args).toEqual(["test.js"]);
        return { status: "exited", exitCode: 0, stdout: "actual", stderr: "" };
      },
    };
    const options = input(sandbox);
    const result = await runEvidenceReview({
      ...options,
      candidateEvidence: [{ path, identity: "file-digest", content }],
      review: {
        ...options.review,
        ports: {
          checker: ({ evidence }) => {
            seen = evidence;
            return {
              verdicts: [
                {
                  schema: "lorelum.judge.verdict/v1",
                  criterionId: "c1",
                  verdict: "met",
                  evidenceIds: [firstCheckId],
                },
              ],
            };
          },
        },
      },
    });
    const envelope = seen.find((item) => item.id === workflowCandidateEvidenceId(path));
    expect(envelope?.text?.length ?? Infinity).toBeLessThan(200_000);
    const view = workflowEvidenceView(seen);
    expect(view.candidate(path)).toEqual({
      evidenceId: workflowCandidateEvidenceId(path),
      candidateIdentity: "sha256:candidate",
      path,
      identity: "file-digest",
      content,
    });
    expect(view.candidate("missing")).toBeUndefined();
    expect(view.check("test")?.result.stdout).toBe("actual");
    expect(view.check("test")?.candidateIdentity).toBe("sha256:candidate");
    expect(view.check("missing")).toBeUndefined();
    expect(result.review?.ok).toBe(true);
    expect(result.checks[0]?.result.status).toBe("passed");
    expect(result.usage).toEqual({ commands: 1, outputBytes: 6 });
    expect(result.enforcement).toBe("unknown");
    const report = composeEvidenceReport(
      {
        diff: "actual diff",
        changes: [path],
        deleted: [],
        workspaceIdentity: "workspace",
        planIdentity: "plan",
        planRevision: 1,
        totalUsage: {
          totalTimeMs: 1,
          commandTimeMs: 1,
          actions: 0,
          commands: 1,
          modelCalls: 0,
          outputBytes: 6,
        },
      },
      result,
    );
    expect(report.quality).toBe("unknown");
  });
  test("uses the real gate and does not invent calibration", async () => {
    const sandbox: SandboxPort = {
      async run() {
        return { status: "exited", exitCode: 0, stdout: "ok", stderr: "" };
      },
    };
    const options = input(sandbox);
    const first = await runEvidenceReview(options);
    if (!first.review?.ok) throw new Error("review fixture invalid");
    const policy = gatePolicy(first.review.value);
    const result = await runEvidenceReview({
      ...options,
      review: {
        ...options.review,
        gate: {
          id: "gate",
          taskClass: "code",
          evidenceShape: "code",
          policy,
        },
      },
    });
    expect(result.gate?.ok).toBe(true);
    if (!result.gate?.ok) return;
    expect(result.gate.value.decision.qualityOutcome).toBe("pass");
    expect(result.gate.value.completeness).toBe("complete");
    expect(result.gate.value.enforcementEligibility).toBe(false);
    expect(result.gate.value.reasons).toContain("calibration_unavailable");
    expect(result.enforcement).toBe("ineligible");
  });
  test("calibration expiring during review cannot enforce at its expiry boundary", async () => {
    const options = input({
      async run() {
        return { status: "exited", exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    const first = await runEvidenceReview(options);
    const { gate, validFrom, validUntil } = enforcedGate(first, "c1", firstCheckId);
    const review = { ...options.review, gate: { ...gate, now: validFrom } };
    try {
      setSystemTime(new Date(validFrom));
      const current = await runEvidenceReview({ ...options, review });
      expect(current.gate?.ok && current.gate.value.enforcementEligibility).toBe(true);
      const expired = await runEvidenceReview({
        ...options,
        review,
        authorize(stage) {
          if (stage === "after_review") setSystemTime(new Date(validUntil));
        },
      });
      expect(expired.gate?.ok && expired.gate.value.decision.executionMode).toBe("diagnostic");
      expect(expired.gate?.ok && expired.gate.value.enforcementEligibility).toBe(false);
      expect(expired.enforcement).toBe("ineligible");
    } finally {
      setSystemTime();
    }
  });
  test("a malformed adapter outcome never produces negative check evidence", async () => {
    for (const outcome of [
      { status: "exited", exitCode: null },
      { status: "failed", exitCode: 0 },
      { status: "exited", exitCode: -1 },
      { status: "exited", exitCode: 256 },
    ]) {
      const options = input({
        // @ts-expect-error Malformed JavaScript adapter results still fail closed at runtime.
        async run() {
          return { ...outcome, stdout: "", stderr: "check unavailable" };
        },
      });
      let received: ProgramCheckerInput["evidence"] = [];
      const result = await runEvidenceReview({
        ...options,
        review: {
          ...options.review,
          ports: {
            checker: ({ evidence }) => {
              received = evidence;
              return {
                verdicts: [
                  {
                    schema: "lorelum.judge.verdict/v1",
                    criterionId: "c1",
                    verdict: "insufficient",
                    evidenceIds: [],
                  },
                ],
              };
            },
          },
        },
      });
      expect(result.checks[0]?.result.status).toBe("unavailable");
      expect(result.checks[0]?.result.exitCode).toBeNull();
      expect(received).toEqual([{ id: firstCheckId, status: "unavailable" }]);
      expect(workflowEvidenceView(received).check("test")).toBeUndefined();
      expect(result.enforcement).toBe("ineligible");
    }
  });
  test("records failure and truncation without treating either as success", async () => {
    let n = 0;
    const sandbox: SandboxPort = {
      async run() {
        return ++n === 1
          ? { status: "exited", exitCode: 1, stdout: "", stderr: "failed" }
          : { status: "truncated", exitCode: null, stdout: "partial", stderr: "" };
      },
    };
    const options = input(sandbox);
    const result = await runEvidenceReview({
      ...options,
      checks: [check, { ...check, id: "other" }],
    });
    expect(result.checks.map(({ result }) => result.status)).toEqual(["failed", "truncated"]);
    expect(result.completeness).toBe("incomplete");
    expect(result.enforcement).toBe("ineligible");
  });
  test("real judge preserves a supported failure alongside unavailable checks", async () => {
    const twoCriteria = {
      ...definition,
      criteria: [
        definition.criteria[0]!,
        {
          ...definition.criteria[0]!,
          id: "c2",
          source: { origin: "contract", ref: "AC-2" },
          evidence: [{ evidenceId: workflowCheckEvidenceId("truncated"), role: "primary" }],
        },
      ],
      metadata: [definition.metadata[0]!, { ...definition.metadata[0]!, criterionId: "c2" }],
    };
    let calls = 0;
    let received: ProgramCheckerInput["evidence"] = [];
    const sandbox: SandboxPort = {
      async run() {
        const position = calls++ % 4;
        if (position === 0)
          return { status: "exited", exitCode: 1, stdout: "", stderr: "real failure" };
        if (position === 1)
          return { status: "truncated", exitCode: null, stdout: "partial output", stderr: "" };
        if (position === 2)
          return { status: "timed_out", exitCode: null, stdout: "timed output", stderr: "" };
        throw new Error("changed workspace");
      },
    };
    const options = input(sandbox);
    const checker = ({ evidence }: ProgramCheckerInput) => {
      received = evidence;
      const first = workflowEvidenceView(evidence).check("test");
      return {
        verdicts:
          first?.result.status === "failed"
            ? [
                {
                  schema: "lorelum.judge.verdict/v1",
                  criterionId: "c1",
                  verdict: "unmet",
                  evidenceIds: [first.evidenceId],
                },
              ]
            : [],
      };
    };
    const review = {
      input: { ...options.review.input, definition: twoCriteria },
      ports: { checker },
    };
    const checks = [
      check,
      { ...check, id: "truncated" },
      { ...check, id: "timeout" },
      { ...check, id: "unavailable" },
    ];
    const first = await runEvidenceReview({ ...options, checks, review });
    if (!first.review?.ok) throw new Error("review fixture invalid");
    const policy = gatePolicy(first.review.value, ["c1", "c2"]);
    const result = await runEvidenceReview({
      ...options,
      checks,
      review: {
        ...review,
        gate: {
          id: "gate",
          taskClass: "code",
          evidenceShape: "code",
          policy,
        },
      },
    });
    expect(received[0]?.status).toBe("present");
    const view = workflowEvidenceView(received);
    expect(view.check("test")?.result.stderr).toBe("real failure");
    for (const id of ["truncated", "timeout", "unavailable"]) {
      expect(view.check(id)).toBeUndefined();
      expect(received).toContainEqual({ id: workflowCheckEvidenceId(id), status: "unavailable" });
    }
    expect(result.checks[1]?.result.stdout).toBe("partial output");
    expect(result.checks[2]?.result.stdout).toBe("timed output");
    expect(result.checks[3]?.errorCode).toBe("error_or_unavailable");
    expect(result.review?.ok).toBe(true);
    if (!result.review?.ok) return;
    expect(result.review.value.completeness).toBe("partial");
    expect(result.gate?.ok).toBe(true);
    if (!result.gate?.ok) return;
    expect(result.gate.value.decision.qualityOutcome).toBe("fail");
    expect(result.gate.value.enforcementEligibility).toBe(false);
    expect(result.completeness).toBe("incomplete");
    expect(result.enforcement).toBe("ineligible");
  });
  test("revalidates between checks and does not execute after denial", async () => {
    let calls = 0;
    const sandbox: SandboxPort = {
      async run() {
        calls++;
        return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const options = input(sandbox);
    const events: EvidenceLifecycleEvent[] = [];
    const result = await runEvidenceReview({
      ...options,
      guard: () => {},
      onEvent: (event) => events.push(event),
      checks: [check, { ...check, id: "other" }],
      authorize(stage) {
        if (stage === "after_check") throw new Error("revoked");
      },
    });
    expect(calls).toBe(1);
    expect(events.at(-1)).toEqual({
      kind: "check",
      id: "test",
      stage: "result",
      status: "completed",
    });
    expect(result.checks[1]?.result.status).toBe("not_started");
    expect(result.stopReason).toContain("revoked");
    expect(result.stopReasonCode).toBe("error_or_unavailable");
    expect(result.review).toBeNull();
    expect(result.enforcement).toBe("ineligible");
  });
  test("does not run on cancellation, and does not publish a revoked review", async () => {
    const controller = new AbortController();
    controller.abort();
    const sandbox: SandboxPort = {
      async run() {
        throw new Error("must not run");
      },
    };
    const cancelled = await runEvidenceReview({ ...input(sandbox), signal: controller.signal });
    expect(cancelled.checks[0]?.result.status).toBe("not_started");
    expect(cancelled.stopReason).toBe("cancelled");
    expect(cancelled.stopReasonCode).toBe("cancelled_or_revoked");
    const ok: SandboxPort = {
      async run() {
        return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const revoked = await runEvidenceReview({
      ...input(ok),
      authorize(stage) {
        if (stage === "after_review") throw new Error("revoked");
      },
    });
    expect(revoked.review).toBeNull();
    expect(revoked.gate).toBeNull();
    expect(revoked.enforcement).toBe("ineligible");
  });
  test("emits real lifecycle checkpoints without exposing evidence or output", async () => {
    const events: EvidenceLifecycleEvent[] = [];
    const authorizations: string[] = [];
    const result = await runEvidenceReview({
      ...input({
        async run() {
          return { status: "exited", exitCode: 0, stdout: "secret output", stderr: "" };
        },
      }),
      guard: () => {},
      authorize(stage) {
        authorizations.push(stage);
      },
      onEvent(event) {
        events.push(event);
        throw new Error("observer failure");
      },
    });
    expect(result.review?.ok).toBe(true);
    expect(authorizations).toEqual([
      "before_check",
      "after_check",
      "before_review",
      "after_review",
    ]);
    expect(events).toEqual([
      { kind: "check", id: "test", stage: "proposed", status: "proposed" },
      { kind: "check", id: "test", stage: "authorization", status: "allowed" },
      { kind: "check", id: "test", stage: "started", status: "started" },
      { kind: "check", id: "test", stage: "result", status: "completed" },
      { kind: "review", id: "review", stage: "proposed", status: "proposed" },
      { kind: "review", id: "review", stage: "authorization", status: "allowed" },
      { kind: "review", id: "review", stage: "started", status: "started" },
      { kind: "review", id: "review", stage: "result", status: "completed" },
    ]);
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  test("reports check outcomes and denial without inventing starts", async () => {
    const events: EvidenceLifecycleEvent[] = [];
    const result = await runEvidenceReview({
      ...input({
        async run() {
          return { status: "truncated", exitCode: null, stdout: "private", stderr: "" };
        },
      }),
      checks: [check, { ...check, id: "denied" }],
      guard: () => {},
      authorize(stage, current) {
        if (stage === "before_check" && current?.id === "denied") throw new Error("private denial");
      },
      onEvent: (event) => events.push(event),
    });
    expect(result.checks.map(({ result }) => result.status)).toEqual(["truncated", "not_started"]);
    expect(events).toContainEqual({
      kind: "check",
      id: "test",
      stage: "result",
      status: "truncated",
    });
    expect(events).toContainEqual({
      kind: "check",
      id: "denied",
      stage: "authorization",
      status: "denied",
    });
    expect(events.some((event) => event.id === "denied" && event.stage === "started")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("private");
  });

  test("requires a guard and prevents side effects when an observer revokes authority", async () => {
    let runs = 0;
    let authorized = true;
    const options = input({
      async run() {
        runs++;
        return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await expect(runEvidenceReview({ ...options, onEvent: () => {} })).rejects.toThrow("guard");
    const events: EvidenceLifecycleEvent[] = [];
    const result = await runEvidenceReview({
      ...options,
      guard() {
        if (!authorized) throw new Error("revoked");
      },
      onEvent(event) {
        events.push(event);
        if (event.kind === "check" && event.status === "allowed") authorized = false;
      },
    });
    expect(runs).toBe(0);
    expect(result.usage.commands).toBe(0);
    expect(events.some((event) => event.stage === "started")).toBe(false);
    expect(result.checks[0]?.result.status).toBe("not_started");
    expect(events).toContainEqual({
      kind: "check",
      id: "test",
      stage: "authorization",
      status: "denied",
    });
    expect(events.some((event) => event.kind === "review")).toBe(false);
  });

  test("a synchronous stop on check start cancels an already dispatched sandbox call", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const result = await runEvidenceReview({
      ...input({
        async run({ signal }) {
          order.push("port");
          await Promise.resolve();
          return signal.aborted
            ? { status: "cancelled", exitCode: null, stdout: "", stderr: "" }
            : { status: "exited", exitCode: 0, stdout: "", stderr: "" };
        },
      }),
      signal: controller.signal,
      guard: () => {},
      onEvent(event) {
        order.push(event.status);
        if (event.stage === "started") controller.abort();
      },
    });
    expect(order).toEqual(["proposed", "allowed", "port", "started", "cancelled"]);
    expect(result.usage.commands).toBe(1);
    expect(result.checks[0]?.result.status).toBe("cancelled");
    expect(result.review).toBeNull();
  });

  test("observer cancellation prevents the next side effect", async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await runEvidenceReview({
      ...input({
        async run() {
          calls++;
          return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
        },
      }),
      signal: controller.signal,
      guard: () => {},
      onEvent(event) {
        if (event.stage === "proposed") controller.abort();
      },
    });
    expect(calls).toBe(0);
    expect(result.stopReason).toBe("cancelled");
  });
  test("reports failures and cancellation from sandbox results", async () => {
    const events: EvidenceLifecycleEvent[] = [];
    let calls = 0;
    const result = await runEvidenceReview({
      ...input({
        async run() {
          calls++;
          return calls === 1
            ? { status: "exited", exitCode: 1, stdout: "", stderr: "" }
            : { status: "cancelled", exitCode: null, stdout: "", stderr: "" };
        },
      }),
      checks: [check, { ...check, id: "cancelled" }],
      guard: () => {},
      onEvent: (event) => events.push(event),
    });
    expect(result.checks.map(({ result }) => result.status)).toEqual(["failed", "cancelled"]);
    expect(events).toContainEqual({ kind: "check", id: "test", stage: "result", status: "failed" });
    expect(events).toContainEqual({
      kind: "check",
      id: "cancelled",
      stage: "result",
      status: "cancelled",
    });
    expect(events.some((event) => event.kind === "review")).toBe(false);
  });

  test("a review observer can revoke authority before the checker starts", async () => {
    let authorized = true;
    let checkerCalls = 0;
    const options = input({
      async run() {
        return { status: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const events: EvidenceLifecycleEvent[] = [];
    const result = await runEvidenceReview({
      ...options,
      guard() {
        if (!authorized) throw new Error("revoked");
      },
      onEvent(event) {
        events.push(event);
        if (event.kind === "review" && event.stage === "started") authorized = false;
      },
      review: {
        ...options.review,
        ports: {
          checker: () => {
            checkerCalls++;
            return { verdicts: [] };
          },
        },
      },
    });
    expect(checkerCalls).toBe(0);
    expect(result.review).toBeNull();
    expect(events).toContainEqual({
      kind: "review",
      id: "review",
      stage: "authorization",
      status: "denied",
    });
  });
});
