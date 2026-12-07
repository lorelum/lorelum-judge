import { isDeepStrictEqual } from "node:util";
import {
  validateWorkflowDecision,
  type WorkflowDecision,
  type WorkflowPlan,
} from "@lorelum/judge-protocol";
import type { PlanningInputs } from "./inputs.js";
import { type Draft, inputError, type PlanningResult, stateError } from "./planning-types.js";

export interface RevisionPlan {
  readonly revision: number;
  readonly carried: WorkflowPlan["conflicts"];
  readonly knownIds: ReadonlySet<string>;
  readonly decision: WorkflowDecision | null;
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
  let decision: WorkflowDecision | null = null;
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
    decision = checked.value;
    if (decision.action !== "resolve")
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
    selected = new Set(decision.conflictIds);
    for (const id of selected) {
      if (!knownIds.has(id))
        return inputError(
          "$.resolution.conflictIds",
          `The displayed plan has no conflict with ID "${id}"`,
        );
    }
    if (!isDeepStrictEqual(draft.reviewedTask, inputs.task))
      return stateError("Review the updated task before resolving the plan");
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
  return {
    ok: true,
    value: { revision: (draft?.plan.revision ?? 0) + 1, carried, knownIds, decision },
  };
}
