import { PlanningSession, planningModelMessages } from "@lorelum/judge-workflow";
import { assert } from "./shared.js";

/** Offline consumer: revise a draft, resolve a displayed conflict, then confirm. */
export async function runWorkflowPlanning() {
  const task = {
    schema: "lorelum.judge.task-contract/v1",
    id: "task-1",
    taskClass: "cli",
    text: "输出 JSON",
  };
  const sources = [
    {
      id: "request",
      kind: "user",
      locator: "request:1",
      version: "1",
      content: "输出 JSON",
      status: "available",
    },
    {
      id: "guide",
      kind: "reference",
      locator: "docs:cli",
      version: "1",
      content: "输出 CSV",
      status: "available",
    },
  ];
  const session = new PlanningSession("plan-1", { task, sources });
  const model = {
    async generate(request) {
      const input = JSON.parse(request.messages[1].content);
      return {
        kind: "structured",
        value: {
          schema: "workflow-plan/v1",
          id: input.id,
          revision: input.revision,
          sources: input.sources,
          task: {
            ...input.task,
            acceptance: [
              { id: "json", text: "输出有效 JSON", source: { origin: "user", ref: "request" } },
            ],
          },
          goal: "输出 JSON",
          scope: ["CLI 输出"],
          steps: [
            {
              id: "implement",
              description: input.instructions || "实现 JSON 输出",
              acceptanceIds: ["json"],
            },
          ],
          checks: [{ id: "verify", description: "解析输出并核对内容", acceptanceIds: ["json"] }],
          nonGoals: ["发布"],
          missing: [],
          conflicts:
            input.revision === 1
              ? [{ id: "format", description: "JSON 还是 CSV？", sourceIds: ["request", "guide"] }]
              : [],
        },
      };
    },
  };
  const signal = new AbortController().signal;
  const config = { model: "offline-planner" };
  const disclosures = [];
  function generate(runId, instructions = "", resolution) {
    const preview = session.previewModelDisclosure(model, instructions, config, resolution);
    // This deterministic example records what the offline host approves at each turn.
    disclosures.push({
      config: preview.request.config,
      messages: planningModelMessages(preview.request),
    });
    const grant = session.authorizeModelDisclosure(model, preview.identity);
    assert(grant.ok, "the reviewed disclosure must be authorized");
    return session.generate({
      model,
      runId,
      signal,
      config,
      instructions,
      resolution,
      disclosureIdentity: grant.value,
    });
  }
  const first = await generate("initial");
  assert(first.ok && !first.value.eligible, "initial plan must await confirmation");
  const revision = await generate("revision", "补充输出验证步骤");
  assert(revision.ok, "revised plan must be generated");
  assert(
    !session.isEligible(first.value.identity, first.value.revision),
    "old plan must not be eligible",
  );
  const conflict = revision.value.plan.conflicts[0];
  assert(conflict?.id === "format", "the session must carry the unresolved format conflict");
  // This offline host keeps its decision events outside the model transcript.
  const hostEvents = new Map();
  function recordHostDecision(ref, action, review, conflictIds = []) {
    hostEvents.set(ref, {
      action,
      planIdentity: review.identity,
      revision: review.revision,
      conflictIds,
    });
    return ref;
  }
  const choiceRef = recordHostDecision("example:choose-json", "resolve", revision.value, [
    conflict.id,
  ]);
  const resolved = await generate("resolve-format", "采用用户要求的 JSON 格式", {
    schema: "workflow-decision/v1",
    action: "resolve",
    planId: revision.value.plan.id,
    revision: revision.value.revision,
    planIdentity: revision.value.identity,
    conflictIds: [conflict.id],
    hostDecisionRef: choiceRef,
  });
  assert(
    disclosures.length === 3 && !JSON.stringify(disclosures).includes(choiceRef),
    "all three turns must be reviewed without disclosing the private host decision reference",
  );
  assert(resolved.ok && !resolved.value.eligible, "resolution must produce a new draft");
  const resolution = resolved.value.resolvedBy;
  assert(
    resolved.value.status === "draft" &&
      resolved.value.decision === null &&
      resolution?.action === "resolve" &&
      resolution.planIdentity === revision.value.identity &&
      resolution.revision === revision.value.revision &&
      hostEvents.get(resolution.hostDecisionRef)?.conflictIds.includes(conflict.id) &&
      resolution.conflictIds.includes(conflict.id),
    "the draft must record the resolution of the reviewed parent",
  );
  const confirmationRef = recordHostDecision("example:confirm-3", "confirm", resolved.value);
  const confirmed = session.confirm(
    resolved.value.identity,
    resolved.value.revision,
    confirmationRef,
  );
  assert(
    confirmed.ok && session.isEligible(resolved.value.identity, resolved.value.revision),
    "revised plan must be explicitly confirmed",
  );
  const handoff = confirmed.value.decision;
  const confirmationEvent = hostEvents.get(handoff?.hostDecisionRef);
  assert(
    handoff?.action === "confirm" &&
      handoff.planIdentity === resolved.value.identity &&
      handoff.revision === resolved.value.revision &&
      confirmationEvent?.action === "confirm" &&
      confirmationEvent.planIdentity === handoff.planIdentity &&
      confirmationEvent.revision === handoff.revision,
    "host must receive the decision bound to the displayed revision",
  );
  const parentResolution = confirmed.value.resolvedBy;
  assert(
    parentResolution?.planIdentity === revision.value.identity &&
      parentResolution.revision === revision.value.revision &&
      parentResolution.hostDecisionRef === resolution.hostDecisionRef,
    "confirming the child must preserve the parent's resolution",
  );
  assert(
    session.review().operationAuthorized === false,
    "plan confirmation must not authorize operations",
  );
  return {
    revision: resolved.value.revision,
    acceptanceProposed: resolved.value.acceptanceProposed,
    hostDecisionRef: handoff.hostDecisionRef,
    resolutionHostDecisionRef: parentResolution.hostDecisionRef,
    operationAuthorized: confirmed.value.operationAuthorized,
  };
}
