import { isDeepStrictEqual } from "node:util";
import {
  validateWorkflowDecision,
  type WorkflowDecision,
  type WorkflowPlan,
} from "@lorelum/judge-protocol";
import type { PlanningInputs } from "./inputs.js";
import {
  type Draft,
  inputError,
  type PlanningResult,
  type ResolutionDecision,
  stateError,
} from "./planning-types.js";

export interface RevisionPlan {
  readonly revision: number;
  readonly carried: WorkflowPlan["conflicts"];
  readonly knownIds: ReadonlySet<string>;
  readonly resolvedBy: ResolutionDecision | null;
  readonly context: {
    readonly previousPlan?: WorkflowPlan;
    readonly selectedConflicts?: WorkflowPlan["conflicts"];
  };
}

function isResolutionDecision(decision: WorkflowDecision): decision is ResolutionDecision {
  return decision.action === "resolve";
}

export function planRevision(
  draft: Draft | null,
  inputs: PlanningInputs,
  resolution: WorkflowDecision | undefined,
  instructions: string,
): PlanningResult<RevisionPlan> {
  const conflicts = draft?.plan.conflicts ?? [];
  const knownIds = new Set(conflicts.map((conflict) => conflict.id));
  const sources = new Map(inputs.sources.map((source) => [source.id, source]));
  const sameTask = draft !== null && isDeepStrictEqual(draft.reviewedTask, inputs.task);
  let resolvedBy: ResolutionDecision | null = null;
  let selected: Set<string> | undefined;
  if (resolution !== undefined) {
    const checked = validateWorkflowDecision(resolution);
    if (!checked.ok) {
      const issues = checked.issues.map((issue) => ({
        ...issue,
        path: `$.resolution${issue.path.slice(1)}`,
      }));
      return { ok: false, error: { kind: "input", issues } };
    }
    const decision = checked.value;
    if (!isResolutionDecision(decision))
      return inputError("$.resolution.action", "Expected a resolve decision");
    if (!instructions.trim())
      return inputError("$.instructions", "Conflict resolution requires the user's instructions");
    if (
      !draft ||
      decision.planId !== draft.plan.id ||
      decision.revision !== draft.plan.revision ||
      decision.planIdentity !== draft.identity
    )
      return stateError(
        "The resolution does not match the displayed plan ID, revision and identity",
      );
    resolvedBy = decision;
    selected = new Set(decision.conflictIds);
    for (const id of selected) {
      if (!knownIds.has(id))
        return inputError(
          "$.resolution.conflictIds",
          `The displayed plan has no conflict with ID "${id}"`,
        );
    }
    if (!sameTask) return stateError("Review the updated task before resolving the plan");
    const reviewedSources = new Map(draft.plan.sources.map((source) => [source.id, source]));
    for (const conflict of conflicts) {
      if (
        selected.has(conflict.id) &&
        conflict.sourceIds.some(
          (id) => !isDeepStrictEqual(reviewedSources.get(id), sources.get(id)),
        )
      )
        return stateError("Review the updated conflict sources before resolving the plan");
    }
  }
  const carried = conflicts.filter(
    (conflict) => !selected?.has(conflict.id) && conflict.sourceIds.every((id) => sources.has(id)),
  );
  // Old steps and criteria may quote withdrawn sources, even if the manifest itself is redacted.
  const context =
    sameTask && isDeepStrictEqual(draft.plan.sources, inputs.sources)
      ? { previousPlan: draft.plan }
      : selected
        ? { selectedConflicts: conflicts.filter((conflict) => selected.has(conflict.id)) }
        : {};
  return {
    ok: true,
    value: { revision: (draft?.plan.revision ?? 0) + 1, carried, knownIds, resolvedBy, context },
  };
}
