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

type Conflict = WorkflowPlan["conflicts"][number];
type ModelConflict = Pick<Conflict, "id" | "sourceIds"> & Partial<Pick<Conflict, "description">>;

export interface RevisionPlan {
  readonly revision: number;
  readonly carried: WorkflowPlan["conflicts"];
  readonly knownIds: ReadonlySet<string>;
  readonly resolvedBy: ResolutionDecision | null;
  readonly withheldDescriptions: ReadonlySet<string>;
  readonly context: {
    readonly previousPlan?: WorkflowPlan;
    readonly knownConflicts: readonly ModelConflict[];
    readonly selectedConflicts?: readonly ModelConflict[];
  };
}

function isResolutionDecision(decision: WorkflowDecision): decision is ResolutionDecision {
  return decision.action === "resolve" && decision.conflictIds !== undefined;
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
  const reviewedSources = new Map(draft?.plan.sources.map((source) => [source.id, source]));
  const changedEvidence = (conflict: Conflict) =>
    conflict.sourceIds.some((id) => !isDeepStrictEqual(reviewedSources.get(id), sources.get(id)));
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
    for (const conflict of conflicts) {
      if (selected.has(conflict.id) && changedEvidence(conflict))
        return stateError("Review the updated conflict sources before resolving the plan");
    }
  }
  const carried = conflicts.filter(
    (conflict) => !selected?.has(conflict.id) && conflict.sourceIds.every((id) => sources.has(id)),
  );
  // A carried description can quote earlier evidence. Preserve it for host review,
  // but keep it out of every subsequent model request once its basis changes.
  const withheld = new Set(
    conflicts
      .filter((c) => !sameTask || changedEvidence(c) || draft?.withheldDescriptions.has(c.id))
      .map((c) => c.id),
  );
  const forModel = (c: Conflict): ModelConflict =>
    withheld.has(c.id) ? { id: c.id, sourceIds: c.sourceIds } : c;
  const previousPlan =
    sameTask && withheld.size === 0 && isDeepStrictEqual(draft.plan.sources, inputs.sources)
      ? draft.plan
      : undefined;
  const context = {
    ...(previousPlan ? { previousPlan } : {}),
    knownConflicts: carried.map(forModel),
    ...(!previousPlan && selected
      ? { selectedConflicts: conflicts.filter((c) => selected.has(c.id)).map(forModel) }
      : {}),
  };
  const withheldDescriptions = new Set(carried.filter((c) => withheld.has(c.id)).map((c) => c.id));
  return {
    ok: true,
    value: {
      revision: (draft?.plan.revision ?? 0) + 1,
      carried,
      knownIds,
      resolvedBy,
      context,
      withheldDescriptions,
    },
  };
}
