# @lorelum/judge-workflow

Provides in-memory, host-driven task planning and a controlled single-run
execution loop via provider-neutral ports. Delivery, long-running revision and
cross-process recovery are not implemented by this package.

## Controlled execution status

The package provides host-owned candidate discovery and a single-use action
session with independent evidence and public judge integration.
`discoverWorkspace` lists tracked, modified, deleted and untracked Git paths,
including ignored files. Supply explicit per-file exclusions with reasons; the
host must review all included material for sensitive content. Discovery and
the resulting hashes are not permission to disclose those files to a model.
Path matching preserves whitespace. Project roots and candidate paths containing
CR or LF are unsupported; discovery rejects them before reading candidate files.
Discovery and snapshotting require the Linux `openat2` source helper; if the
helper or kernel support is unavailable they fail closed. The review identity
binds the source root, file contents and modes, and the paths and permission bits
of existing parent directories of included Git paths. This includes a directory
left empty by deleting a tracked file. Unrelated empty source directories and
directories containing only excluded paths stay outside the snapshot.
The returned review owns a live root descriptor. Pass that review to
`new ControlledExecutionSession(plan, review)` to transfer ownership. Its
candidate list remains available for display. To abandon discovery before
transfer, call `await closeWorkspaceReview(review)`. After transfer, that call
is harmless and a second session requires fresh discovery. Call
`await session.close()` to abandon a session before implementation. Once
implementation starts, the runner closes the descriptor when it stops.
Git HEAD, index facts and local configuration are identified and rechecked around
discovery and snapshotting. This detects observable changes, but is not an atomic
Git metadata snapshot and does not prove resistance to transient malicious changes.
Each included file is checked against its reviewed identity and mode as it is
copied. The final check covers Git metadata, untracked names and the pinned
root. Execution uses the verified private bytes even if the source file changes
after it has been copied.

`ControlledExecutionSession` requires a current confirmed `PlanningSession`
and a separate host `authorize` call over the exact permission identity. Its
structured model actions can read and write only approved paths, require an
expected old-content hash for writes, and never write back to the source project.
Writes are staged in a private temporary file; the target's previous content and
current authorization are rechecked immediately before atomic replacement.
Cancelled or conflicting writes remove the staged file without replacing the target.
Plan invalidation, revocation, expiration and cancellation stop subsequent actions.
The host must keep these objects and the snapshot under its own control.
The host owns each returned private workspace, including on failure. After
inspecting `result.workspaceRoot`, call `await result.removeWorkspace?.()`
in a `finally` block. This bound cleanup restores directory access as needed
and unlinks symlinks inside the stopped workspace. Repeated calls are safe.

`implement` accepts an optional `onEvent` observer for actual model, action,
check, review and termination checkpoints. Events contain metadata, not file
contents or command output; path and command references may still require
filtering. The trusted host assigns session identity and sequence and projects
only data permitted for display. Listening does not authorize a call or change
how it is metered. `authorizeModelCall`, when supplied, approves each exact
request before dispatch, including independent review attempts. A host can
revoke during a callback; authority is rechecked before dispatch. Observer
exceptions do not change the outcome. Judge owns independent attempt timeouts;
a timed-out attempt is not a revocation of the execution permission.
Events are in-memory observations, not a persistent history or proof of model reasoning.

For a program-based judge review, the trusted host must also pass the exact
`verification.review.ports.checker` function as the fourth `authorize` argument.
Its declared checker identity is part of the approved verification configuration;
the live function is bound by object identity and cannot be supplied by a model
or reconstructed from JSON. The checker is trusted host code, not sandboxed
candidate code, and must honor the supplied cancellation signal.

Approved commands are executed through the injected sandbox. The supported hard
limits cover time, model/action/command counts and output; requesting file-byte,
memory or cost limits is rejected rather than silently ignored. If a separately
approved verification configuration is supplied, the session copies the stopped
candidate into an independent runner, runs authorized checks and invokes the
public judge review. Success and early failures attempt to construct a validated
protocol record chain, with missing evidence marked unknown or not started.
`implement()` returns the execution status, usage and diff availability for every
terminal outcome. `result.reasonCode` gives the workflow stop cause and is `null`
on completion. Use `evidence.stopReasonCode` and each check's optional `errorCode`
for the corresponding observations. Free-text reasons are local diagnostics and
may contain untrusted data. Read the protocol report from `result.records?.report`
and the review details from `result.detailReport`. A checker can use
`workflowEvidenceView(evidence)` to look up a file by path or a check by ID.
The frozen candidate identity and diff cover every child directory in the private
tree, including empty directories. The independent copy preserves their modes,
including sticky and set-group-ID bits. The snapshot root stays private to the host.
The task's total time limit stops model and sandbox work. After stopping, local
failure-report collection has a separate maximum of two seconds, 4 MiB of
diagnostic data and 4096 inspected/accounted entries; it never calls the model
or sandbox. An exceeded limit marks the diff unavailable rather than reporting
an empty diff as fact. The source helper is aborted on the diagnostic deadline.
Stopping and resource cleanup are control-plane operations outside the task's
execution budget; filesystem cleanup may still depend on the operating system.
The Linux bubblewrap consumer example exercises the complete path with a real
temporary Git project and deterministic model; unsupported environments fail
closed. Completion is not a quality verdict or permission to deliver.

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
receives the full previous plan only when the task and source manifest still match
and all carried conflict descriptions are still eligible for disclosure.

**Migration from `grantModelDisclosure`:** that method was removed. Callers must preview each request, obtain approval for that preview, and pass the resulting single-use identity to `generate`. Existing callers that use the old method are not source-compatible.

Before each model call, use `previewModelDisclosure(model, instructions?, config?, resolution?)`.
Present the recipient, `preview.request.config` and `planningModelMessages(preview.request)`
to the user. These are the exact system and user messages the port will receive. The
preview contains only eligible revision context. A resolution includes its parent plan
identity and selected conflict IDs while the host retains its decision reference.
Omit `config` to use the port's default model.

After the user approves, call `authorizeModelDisclosure(model, preview.identity)`.
Pass the returned identity to `generate` with the same model object, instructions,
configuration and resolution. A grant permits one model call. Changed inputs or
`revokeModelDisclosure()` invalidate pending previews and grants. Authorizing a different
recipient or generation configuration immediately invalidates the confirmed plan and any
execution permission based on it. Omitting the configuration selects the port default;
omitting an individual setting is distinct from explicitly setting a value. Previewing
a change or authorizing the same recipient and settings does not invalidate confirmation.

`generate({ model, runId, signal, disclosureIdentity, instructions?, config?, resolution? })`
requests a tool-free proposal, accepts a JSON message or structured response, validates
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
to both `previewModelDisclosure` and `generate`. Set `planId`, `revision` and `planIdentity`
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
import { planningModelMessages, PlanningSession } from "@lorelum/judge-workflow";

// task, sources and model are supplied by the host.
const session = new PlanningSession("plan-1", { task, sources });
const preview = session.previewModelDisclosure(model);
const messages = planningModelMessages(preview.request);
// Present messages, preview.request.config and the recipient. Proceed after explicit approval.
const authorization = session.authorizeModelDisclosure(model, preview.identity);
if (!authorization.ok) throw authorization.error;
const disclosureIdentity = authorization.value;
const proposal = await session.generate({ model, runId: "planning-1", signal, disclosureIdentity });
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
