import type { ReviewPlan, SourceIssue, SourceSnapshot } from "@lorelum/judge-protocol";
import { executeCodeReview } from "../review/index.js";
import type { SourceSession } from "../sources/types.js";
import type { EvaluationSources } from "./collect.js";
import type { CodeEvaluationDraft } from "./finalize.js";
import type { EvaluationInput } from "./input.js";
import { evaluationEvidence } from "./plan.js";
import type { ContextSelection } from "./prepare-validation.js";
import { githubEvidenceOrder, prioritizePullEvidence, pullEvidenceOrder } from "./pull-evidence.js";
import { recoverEvidence } from "./recover.js";
import { recoveryReadAllowance } from "./recovery-selection.js";

interface MeasurementContext {
  source: SourceSnapshot;
  plan: ReviewPlan;
  selection: ContextSelection;
  focusedIds: Set<string>;
  readsLeft: number;
  pull: boolean;
  session: SourceSession | undefined;
}

export async function measureEvaluation(
  { ports, rounds, budget, saved }: EvaluationInput,
  report: CodeEvaluationDraft,
  { references, requiredFollowUps }: EvaluationSources,
  { source, plan, selection, focusedIds, readsLeft, pull, session }: MeasurementContext,
  signal: AbortSignal,
  diagnostics: SourceIssue[],
  limitations: string[],
): Promise<void> {
  if (pull) {
    prioritizePullEvidence(
      source,
      focusedIds,
      references,
      selection.requirements,
      requiredFollowUps,
      budget,
      saved !== undefined,
    );
  }
  const ordered = pull
    ? pullEvidenceOrder(source.items, focusedIds, budget)
    : githubEvidenceOrder(source.items, focusedIds);
  const evaluated = await executeCodeReview(
    {
      definition: plan.definition,
      evidence: evaluationEvidence(ordered, focusedIds, pull ? budget : undefined),
      method: ports.method,
      plan,
      source,
      followUpReferences: requiredFollowUps,
      signal,
      ...(ports.timeoutMs === undefined ? {} : { timeoutMs: ports.timeoutMs }),
    },
    ports,
  );
  if (!evaluated.ok) {
    for (const issue of evaluated.issues)
      diagnostics.push({ code: issue.code, message: issue.message });
    throw new Error("evaluation input failed validation");
  }
  report.execution = evaluated.value.execution;
  if (evaluated.value.result !== undefined) report.result = evaluated.value.result;
  if (pull && report.result?.pending.length && !signal.aborted) {
    const recoveryReads = recoveryReadAllowance(
      report.execution,
      saved !== undefined,
      rounds,
      readsLeft,
    );
    if (recoveryReads !== undefined) {
      const supplement = await recoverEvidence(
        report.result.pending,
        source,
        plan,
        report.execution,
        session,
        recoveryReads,
        ports,
        signal,
        limitations,
      );
      if (supplement) report.evidenceRecovery = supplement;
    }
  }
}
