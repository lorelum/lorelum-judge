# @lorelum/judge-workflow

Provides in-memory, host-driven task planning via a provider-neutral `ModelPort`.
Planning is implemented; implementation, revision execution, delivery, budgets and
long-running orchestration are not implemented by this package.

## Planning

Create `new PlanningSession(planId, { task, sources })` with versioned
`WorkflowSource` records and either a complete protocol `TaskContract` or a
`CandidateTask` containing only `schema`, `id`, `taskClass` and `text`. In the
latter mode the model proposes acceptance criteria: `review().acceptanceProposed`
is true and the host must present those criteria as proposals, not as requirements
already asserted by the user. Every proposed criterion must reference an available
host-provided source. Candidate origin labels are constrained by source kind; a
model cannot assert a prior user decision. References alone do not establish that
the source actually supports the proposed text: the user must review it.

In a workflow plan, each acceptance `source.ref` resolves to the `id` of an
available entry in the supplied sources. For an external decision, policy or
contract, use its reference as that entry's `id` and put its address in `locator`.
The constructor and `updateInputs` check these links and the source manifest before generation.
`validatePlanningInputs` is available from this workflow package for hosts that
want the same validation issues before creating a session. On revision, the model
receives the full previous plan only when the task and source manifest still match.

`generate({ model, runId, signal, instructions?, config? })` asks the model for a
proposal with no tools; it accepts a JSON message or structured response, validates
the complete protocol plan and provenance, and rejects changes to the supplied task
metadata, fixed acceptance criteria, sources, ID or revision. `review()` returns a
detached snapshot including the full plan, identity, revision, status, eligibility
and `operationAuthorized: false`. `PlanningResult` distinguishes `input` (host
validation issues), `state` (stale or ineligible review), `model` (adapter
failure), and `response` (invalid model proposal). Invalid constructor input throws.

The host presents that review to the user. Only an explicit host call to
`confirm(identity, revision, hostDecisionRef)` can confirm the exact displayed draft. Unresolved
conflicts prevent confirmation.
Each conflict has a stable `id`, a description and at least one source ID.
On revision the session carries forward each open conflict whose cited IDs
remain in the manifest, then appends new conflicts from the model. Reusing
an ID from the previous plan rejects the proposal, including on a resolution.
Removing a cited source via `updateInputs` drops the affected conflict from
the next draft. Changing a source under the same ID carries the conflict forward.

To resolve conflicts, pass a complete `WorkflowDecision` with `action: "resolve"`
in `generate`'s `resolution` option. Set `planId`, `revision` and `planIdentity`
from the displayed parent, select its `conflictIds`, supply the host event in
`hostDecisionRef`, and pass the user's `instructions` separately. A change to
the host task or a selected conflict's source requires a new review. Remaining
conflicts block confirmation. `PlanReview.resolvedBy` records the parent decision
that produced this draft. Confirming the child sets `PlanReview.decision` for
the child's own identity and preserves `resolvedBy`.

`isEligible(identity, revision)` checks that exact confirmation. Eligibility means only that the plan is confirmed, **not** that
network access, installation, credentials, file changes, command execution, review,
commit, push, release or deployment are authorized.

The returned review carries a validated `WorkflowDecision` in `decision`, with
the host audit reference, action, plan ID, identity and revision. The host may
save this record with its review. For current eligibility, consult the session
so a later revocation or invalidation takes effect.

```ts
import { PlanningSession } from "@lorelum/judge-workflow";

// task, sources and model are supplied by the host.
const session = new PlanningSession("plan-1", { task, sources });
const proposal = await session.generate({ model, runId: "planning-1", signal });
if (!proposal.ok) throw proposal.error;

// Present proposal.value to the user. Only after the user explicitly confirms
// that exact review may the host call:
const decision = session.confirm(proposal.value.identity, proposal.value.revision, hostDecisionRef);
if (!decision.ok) throw decision.error;
const confirmed = session.isEligible(proposal.value.identity, proposal.value.revision);
// confirmed does not grant permission to execute any operation.
```

To request proposed acceptance criteria instead, supply task metadata without
`acceptance`, for example:

```ts
const task = {
  schema: "lorelum.judge.task-contract/v1" as const,
  id: "task-1",
  taskClass: "cli",
  text: "Add JSON output",
};
const session = new PlanningSession("plan-1", { task, sources });
// Generate and review as above; acceptanceProposed is true.
```

In candidate mode a later `generate` with user adjustment instructions may propose
different criteria. With a complete TaskContract, criteria remain fixed unless the
host explicitly replaces the input task via `updateInputs`.

Call `generate` with user instructions to request a revised proposal. Starting a
generation invalidates any prior confirmation, even when generation fails; a new
proposal must be reviewed and confirmed again. Use `updateInputs({ task, sources })`
when requirements or source content, versions or availability change. This preserves
the old review but invalidates it until a new proposal is generated and confirmed;
unchanged valid inputs preserve confirmation. A rejected input update also
invalidates the old confirmation and retains the last accepted inputs.
Conflicting material must be resolved before confirmation. `revoke(hostDecisionRef)`
withdraws confirmation and `invalidate(hostDecisionRef)` explicitly invalidates the plan.
Automatic invalidation preserves both audit records and sets the status to
`invalidated`. Eligibility becomes false. An ordinary new draft starts with both
records null. An in-flight response
or reentrant response property cannot overwrite a later input or state change, or
publish a plan after cancellation. The host is responsible for reporting new
material and conflicts and supplying genuine user decisions; the model cannot
authenticate the user or approve its own work.

State is held only in the session instance. There is no persistence, recovery,
identity authentication, sandbox, independent verification of source truth, or
operational authorization. Keep the session under host control; a model and its
source text are untrusted. No external provider or API key is bundled.
