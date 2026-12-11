import { randomUUID } from "node:crypto";
import {
  type CodeSourceRole,
  reviewPlanIdentity,
  type SourceIssue,
  type SourceSnapshot,
} from "@lorelum/judge-protocol";
import type { SourceSession } from "../sources/types.js";
import {
  acquireEvaluationSources,
  authorizeEvaluationSources,
  emptyEvaluationSource,
  mergeSources,
} from "./collect.js";
import {
  type CodeEvaluationDraft,
  type EvaluationStage,
  finalizeCodeEvaluationReport,
} from "./finalize.js";
import { type EvaluationInput, validateEvaluationInput } from "./input.js";
import { measureEvaluation } from "./measure.js";
import { makeEvaluationPlan } from "./plan.js";
import { prepareEvaluationPlan } from "./prepare-plan.js";
import { CODE_REPORT_RENDERER_VERSION, renderCodeEvaluation } from "./render.js";
import type { EvaluateCodeInput, EvaluateCodeResult, EvaluationPorts } from "./types.js";

/** One high-level evaluation. Sources and preparation are explicit, bounded, and read-only. */
export async function evaluateCode(
  raw: EvaluateCodeInput,
  ports: EvaluationPorts,
): Promise<EvaluateCodeResult> {
  let configuration: EvaluationInput;
  try {
    configuration = validateEvaluationInput(raw, ports);
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          path: "$",
          code: "invalid_input",
          message: error instanceof Error ? error.message : "invalid evaluation input",
        },
      ],
    };
  }
  const { input, saved, budget } = configuration;
  ports = configuration.ports;
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort("user_cancelled");
  ports.signal?.addEventListener("abort", abort, { once: true });
  if (ports.signal?.aborted) abort();
  const timer =
    ports.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort("evaluation_timeout");
        }, ports.timeoutMs);
  const request =
    input.request ?? "检查所提供代码中有依据的问题，说明整体状况、具体影响与未检查内容。";
  const sessions: SourceSession[] = [];
  const roles: (CodeSourceRole | undefined)[] = [];
  const report: CodeEvaluationDraft = {
    schema: "lorelum.judge.code-evaluation-report/v1",
    id: input.id ?? `evaluation-${randomUUID()}`,
    request,
    source: emptyEvaluationSource(),
    preparation: [],
    rendererVersion: CODE_REPORT_RENDERER_VERSION,
  };
  const diagnostics: SourceIssue[] = [];
  const limitations: string[] = [];
  let phase: EvaluationStage = "sources";
  let failureStage: EvaluationStage | undefined;
  let freshness: SourceSnapshot | undefined;
  let verifiedBeforePlan = false;
  try {
    const acquired = await acquireEvaluationSources(
      configuration,
      sessions,
      roles,
      report,
      controller.signal,
    );
    authorizeEvaluationSources(
      acquired.refresh(),
      acquired.selectors,
      ports.allowModelDisclosure,
      diagnostics,
    );
    phase = "preparation";
    const singlePull =
      saved || sessions.length === 1
        ? report.source.comparisons.find(({ kind }) => kind === "pull:merge-base")
        : undefined;
    const { selection, task, requirements, focusedIds, readsLeft } = await prepareEvaluationPlan(
      configuration,
      report,
      acquired,
      sessions,
      singlePull?.source,
      controller.signal,
      diagnostics,
    );
    for (const session of sessions) await session.verify();
    verifiedBeforePlan = true;
    const source = acquired.refresh();
    if (controller.signal.aborted) throw new Error("cancelled");
    if (!source.consistent) throw new Error("source changed while reading");
    const plan = makeEvaluationPlan(request, source, { ...selection, task, requirements }, budget);
    const planId = reviewPlanIdentity(plan);
    if (!planId.ok) throw new Error("plan validation failed");
    report.plan = plan;
    report.planIdentity = planId.identity;
    phase = "evaluation";
    await measureEvaluation(
      configuration,
      report,
      acquired,
      {
        source,
        plan,
        selection,
        focusedIds,
        readsLeft,
        pull: singlePull !== undefined,
        session: sessions[0],
      },
      controller.signal,
      diagnostics,
      limitations,
    );
    for (const session of sessions) await session.verify();
    if (controller.signal.aborted) throw new Error("cancelled");
    // Freshness observations do not replace the snapshot bound to the measured plan.
    if (!saved) freshness = mergeSources(sessions, roles);
  } catch {
    failureStage = phase;
    // A failed planner must not leave a newly acquired PR looking verified
    // when its base/head or linked requirements moved during acquisition.
    if (
      !verifiedBeforePlan &&
      !controller.signal.aborted &&
      phase === "preparation" &&
      sessions.length === 1 &&
      sessions[0]?.snapshot.comparisons[0]?.kind === "pull:merge-base"
    ) {
      await sessions[0].verify();
      freshness = sessions[0].snapshot;
      report.source.consistent &&= freshness.consistent;
      report.source.issues = [...freshness.issues];
    }
    if (sessions.length > 0 && report.source.items.length === 0)
      report.source = mergeSources(sessions, roles);
  } finally {
    clearTimeout(timer);
    ports.signal?.removeEventListener("abort", abort);
  }
  const stop = timedOut
    ? { kind: "timeout" as const, stage: phase }
    : controller.signal.aborted
      ? { kind: "cancelled" as const, stage: phase }
      : failureStage === undefined
        ? undefined
        : { kind: "failed" as const, stage: failureStage };
  const finalized = finalizeCodeEvaluationReport(report, {
    issues: diagnostics,
    limitations,
    ...(stop === undefined ? {} : { stop }),
    ...(freshness === undefined ? {} : { freshness }),
  });
  if (!finalized.ok) return finalized;
  return { ok: true, value: finalized.value, text: renderCodeEvaluation(finalized.value) };
}

export { finalizeCodeEvaluationReport } from "./finalize.js";
export { CODE_STANDARDS, CODE_STANDARDS_VERSION } from "./plan.js";
export { CODE_REPORT_RENDERER_VERSION, renderCodeEvaluation } from "./render.js";
export type {
  EvaluateCodeInput,
  EvaluateCodeResult,
  EvaluationLimits,
  EvaluationPorts,
} from "./types.js";
