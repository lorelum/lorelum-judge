import { randomUUID } from "node:crypto";
import { collectCodeSources } from "@lorelum/judge";
import {
  type CodeEvaluationReport,
  type CodeSuggestionReport,
  identityOf,
  validateWorkflowDecision,
  type WorkflowDecision,
  type WorkflowSource,
} from "@lorelum/judge-protocol";
import { isModelPortError } from "@lorelum/judge-runtime";
import {
  type PlanningResult,
  PlanningSession,
  planningModelMessages,
} from "@lorelum/judge-workflow";
import {
  approvalRequestId,
  type Emit,
  type ModelSelection,
  type ResetReason,
} from "./controller-context.js";
import { pullRequestRepositories } from "./github-pull.js";
import { parsePullRequestUrl, readReviewInput } from "./review-input.js";
import type { TaskRun } from "./task-stop.js";
import type { ActionPayloads, WorkspaceCommand } from "./workspace-actions.js";
import { WorkspaceRejection, type WorkspaceState } from "./workspace-contract.js";

type PlanningCommand = Extract<WorkspaceCommand, { action: `planning.${string}` }>;
type ProjectSelection = { paths?: readonly string[]; workspaceIdentity?: string };
type PlanReplacement = Extract<ResetReason, "planReplaced" | "pullRequestPlan">;
type PendingDisclosure = Omit<NonNullable<WorkspaceState["disclosure"]>, "authorized"> & {
  requestId: string | null;
};

interface PlanningDependencies {
  readonly emit: Emit;
  readonly githubToken: string | undefined;
  requireModel(): ModelSelection;
  workspaceIdentity(): string | undefined;
  selectedPathsForNewPlan(
    paths: readonly string[] | undefined,
    expectedIdentity: string | undefined,
  ): WorkflowSource | undefined;
  selectedEvaluation(): CodeEvaluationReport | null;
  selectedSuggestions(): CodeSuggestionReport | null;
  resetSession(reason: PlanReplacement): void;
  invalidateChat(): void;
  revokeExecutionProposal(reason: "generate" | "reject"): void;
  refuseSecrets(value: unknown): void;
}

function planningInputs(
  { id, text, materials }: { id: string; text: string; materials?: string },
  projectSource: WorkflowSource | undefined,
  reference: WorkflowSource,
  related?: WorkflowSource,
) {
  const sources: WorkflowSource[] = [
    {
      id: "request",
      kind: "user",
      locator: "user",
      version: "1",
      content: text,
      status: "available",
    },
    reference,
  ];
  if (related) sources.push(related);
  if (materials)
    sources.push({
      id: "material",
      kind: "reference",
      locator: "local-user-material",
      version: "1",
      content: materials,
      status: "available",
    });
  if (projectSource) sources.push(projectSource);
  return {
    task: { schema: "lorelum.judge.task-contract/v1", id, taskClass: "code", text } as const,
    sources,
  };
}

function unwrap<T>(result: PlanningResult<T>): T {
  if (result.ok) return result.value;
  if (result.error.kind === "model" && isModelPortError(result.error.error))
    throw new WorkspaceRejection("Configured model request failed");
  throw new WorkspaceRejection("Planning failed: invalid input or planning state");
}

export class PlanningController {
  #plan: { session: PlanningSession; workspaceIdentity: string | undefined } | undefined;
  #disclosure: PendingDisclosure | undefined;
  #active: { run: TaskRun; controller: AbortController } | undefined;
  #generation = 0;

  constructor(private readonly deps: PlanningDependencies) {}

  get run(): TaskRun | null {
    return this.#active?.run ?? null;
  }

  view(): Pick<
    WorkspaceState,
    "planningSessionIdentity" | "plan" | "planningRunning" | "disclosure"
  > {
    const pending = this.#disclosure;
    return {
      planningSessionIdentity: this.#plan?.session.sessionIdentity ?? null,
      plan: this.#plan?.session.review() ?? null,
      planningRunning: !!this.#active,
      disclosure: pending
        ? {
            identity: pending.identity,
            recipient: pending.recipient,
            mode: pending.mode,
            request: pending.request,
            instructions: pending.instructions,
            ...(pending.resolution ? { resolution: pending.resolution } : {}),
            authorized: pending.requestId !== null,
          }
        : null,
    };
  }

  requirePlan(): PlanningSession {
    if (!this.#plan) throw new WorkspaceRejection("Create a planning session first");
    const { session, workspaceIdentity } = this.#plan;
    if (workspaceIdentity !== undefined && workspaceIdentity !== this.deps.workspaceIdentity())
      throw new WorkspaceRejection("Plan or workspace is not current");
    return session;
  }

  reset(reason: ResetReason): void {
    ++this.#generation;
    const plan = this.#plan;
    const bound = plan?.workspaceIdentity !== undefined;
    const preserveConfirmation =
      reason === "workspaceChanged" &&
      !bound &&
      !this.#disclosure &&
      plan?.session.review()?.eligible;
    this.#disclosure = undefined;
    if (
      reason === "planReplaced" ||
      reason === "pullRequestPlan" ||
      reason === "closed" ||
      (reason === "workspaceChanged" && bound)
    )
      this.#plan = undefined;
    if (!preserveConfirmation) plan?.session.revokeModelDisclosure();
    this.#stopRun();
  }

  #stopRun(): void {
    const operation = this.#active;
    if (!operation) return;
    this.#active = undefined;
    operation.controller.abort();
    this.deps.emit("planning", "result", "cancelled", operation.run.identity);
  }

  #checkGeneration(generation: number): void {
    if (this.#generation !== generation) throw new WorkspaceRejection("Planning was superseded");
  }

  #beginReplacement(reason: PlanReplacement): void {
    // Our reset is part of the synchronous session reset. A second generation means
    // a cancellation observer initiated another change before it returned.
    const generation = this.#generation + 1;
    this.deps.resetSession(reason);
    this.#checkGeneration(generation);
  }

  #projectSource(selection: ProjectSelection) {
    return this.deps.selectedPathsForNewPlan(selection.paths, selection.workspaceIdentity);
  }

  #replacePlan(session: PlanningSession, projectSource: WorkflowSource | undefined): void {
    this.#beginReplacement("planReplaced");
    this.#plan = { session, workspaceIdentity: projectSource?.version };
    this.deps.emit("planning", "result", "created");
  }

  async #runOperation<T>(
    requestId: string,
    status: "created" | "completed",
    superseded: string,
    work: (run: TaskRun, signal: AbortSignal) => Promise<T>,
    commit: (result: T) => void,
  ): Promise<void> {
    const run = { identity: randomUUID(), requestId };
    const controller = new AbortController();
    this.#active = { run, controller };
    this.deps.emit("planning", "started", "started", run.identity);
    const { signal } = controller;
    try {
      // A started observer can stop this exact run, even before its first I/O.
      signal.throwIfAborted();
      const result = await work(run, signal);
      signal.throwIfAborted();
      this.#active = undefined;
      commit(result);
    } catch (error) {
      if (signal.aborted) throw new WorkspaceRejection(superseded);
      this.#active = undefined;
      this.deps.emit("planning", "result", "failed", run.identity, "error");
      throw error;
    }
    this.deps.emit("planning", "result", status, run.identity);
  }

  #fromPullRequest(data: ActionPayloads["planning.fromPullRequest"]): Promise<void> {
    this.deps.refuseSecrets(data);
    const target = parsePullRequestUrl(data.url);
    if (!target) throw new WorkspaceRejection("Target must be a public GitHub pull request URL");
    const { url } = target;
    if (url !== data.url) this.deps.refuseSecrets(url);
    const projectSource = this.#projectSource(data);
    this.#beginReplacement("pullRequestPlan");
    return this.#runOperation(
      data.id,
      "created",
      "Pull request planning was superseded",
      async (_, signal) => {
        const token = this.deps.githubToken;
        const access = token ? await pullRequestRepositories(url, signal, token) : undefined;
        signal.throwIfAborted();
        if (access && !access.repositories) throw new WorkspaceRejection(access.error);
        if (access) this.deps.refuseSecrets(access.repositories);
        const source = await collectCodeSources(
          { kind: "github", url },
          {
            signal,
            ...(access?.repositories && token
              ? { github: { repositories: access.repositories, token } }
              : {}),
          },
        );
        signal.throwIfAborted();
        await source.verify();
        signal.throwIfAborted();
        const snapshot = source.snapshot;
        if (
          !snapshot.consistent ||
          snapshot.issues.some((issue) => issue.fatal || issue.code === "verification_unavailable")
        )
          throw new WorkspaceRejection("Pull request source could not be read and verified");
        if (!snapshot.items.some((item) => item.role === "target"))
          throw new WorkspaceRejection("Pull request has no readable changed code");
        const identity = identityOf(snapshot.schema, snapshot);
        if (!identity.ok) throw new WorkspaceRejection("Pull request source identity unavailable");
        return new PlanningSession(
          data.id,
          planningInputs(data, projectSource, {
            id: "pull-request",
            kind: "reference",
            locator: url,
            version: identity.identity,
            content: JSON.stringify(snapshot),
            status:
              snapshot.omitted.length ||
              snapshot.items.some((item) => !item.complete) ||
              snapshot.issues.length
                ? "truncated"
                : "available",
          }),
        );
      },
      (session) => {
        this.#plan = { session, workspaceIdentity: projectSource?.version };
      },
    );
  }

  #fromEvaluation(data: ActionPayloads["planning.fromEvaluation"]): void {
    if (readReviewInput(data.text).pullRequests.length)
      throw new WorkspaceRejection(
        "A pull request must be read as the planning source, not paired with a previous evaluation",
      );
    const report = this.deps.selectedEvaluation();
    if (!report) throw new WorkspaceRejection("A usable evaluation is required for planning");
    if (data.evaluationId !== report.id || data.sourceIdentity !== report.sourceIdentity)
      throw new WorkspaceRejection(
        "Evaluation identity does not match the current planning source",
      );
    const advice = this.deps.selectedSuggestions();
    const projectSource = this.#projectSource(data);
    const inputs = planningInputs(
      data,
      projectSource,
      {
        id: "evaluation",
        kind: "reference",
        locator: `evaluation:${report.id}`,
        version: report.sourceIdentity,
        content: JSON.stringify({
          status: report.status,
          request: report.request,
          source: report.source,
          result: report.result,
          issues: report.issues,
          limitations: report.limitations,
        }),
        status:
          report.source.omitted.length || report.source.items.some((item) => !item.complete)
            ? "truncated"
            : "available",
      },
      advice
        ? {
            id: "suggestions",
            kind: "reference",
            locator: "evaluation-suggestions",
            version: advice.evaluationIdentity,
            content: JSON.stringify({
              status: advice.status,
              result: advice.result,
              gaps: advice.gaps,
              limitations: advice.limitations,
            }),
            status: "available",
          }
        : undefined,
    );
    if (data.conversation)
      inputs.sources.push({
        id: "conversation",
        kind: "reference",
        locator: "visible-conversation",
        version: "1",
        content: data.conversation,
        status: "available",
      });
    this.#replacePlan(new PlanningSession(data.id, inputs), projectSource);
  }

  #preview(data: ActionPayloads["planning.preview"]): void {
    const plan = this.requirePlan();
    const current = plan.review();
    if (
      (current?.identity ?? plan.sessionIdentity) !== data.identity ||
      current?.revision !== data.revision
    )
      throw new WorkspaceRejection("Plan identity or revision does not match");
    const model = this.deps.requireModel();
    const instructions = data.instructions ?? "";
    let resolution: WorkflowDecision | undefined;
    if (data.resolution !== undefined) {
      const { planId, revision, planIdentity, conflictIds } = data.resolution;
      const decision = validateWorkflowDecision({
        schema: "workflow-decision/v1",
        action: "resolve",
        planId,
        revision,
        planIdentity,
        conflictIds,
        hostDecisionRef: `local:resolve:${randomUUID()}`,
      });
      if (!decision.ok) throw new WorkspaceRejection("Invalid conflict resolution");
      resolution = decision.value;
    }
    const preview = plan.previewModelDisclosure(
      model.model,
      instructions,
      model.config,
      resolution,
    );
    const messages = planningModelMessages(preview.request);
    this.deps.refuseSecrets(preview.request);
    this.deps.refuseSecrets(messages);
    this.#disclosure = {
      ...preview,
      request: { ...preview.request, messages },
      instructions,
      ...(resolution ? { resolution } : {}),
      recipient: model.recipient,
      mode: model.mode,
      requestId: null,
    };
    this.deps.emit("disclosure", "proposed", "proposed");
  }

  #generate(data: ActionPayloads["planning.generate"]): Promise<void> {
    const pending = this.#disclosure;
    const model = this.deps.requireModel();
    if (
      !pending?.requestId ||
      pending.requestId !== data.requestId ||
      pending.identity !== data.identity
    )
      throw new WorkspaceRejection("Explicit authorization of this disclosure is required");
    const plan = this.requirePlan();
    const generation = ++this.#generation;
    this.#disclosure = undefined;
    this.deps.invalidateChat();
    this.#checkGeneration(generation);
    this.deps.revokeExecutionProposal("generate");
    this.#checkGeneration(generation);
    this.#stopRun();
    this.#checkGeneration(generation);
    return this.#runOperation(
      data.requestId,
      "completed",
      "Planning was superseded",
      async (run, signal) => {
        const result = await plan.generate({
          model: model.model,
          runId: run.identity,
          signal,
          disclosureIdentity: pending.identity,
          instructions: pending.instructions,
          ...(pending.resolution ? { resolution: pending.resolution } : {}),
          ...(model.config ? { config: model.config } : {}),
        });
        if (!result.ok && result.error.kind === "response")
          throw new WorkspaceRejection(
            "Model returned an invalid plan proposal. Preview and authorize a new request to retry.",
          );
        unwrap(result);
      },
      () => this.deps.invalidateChat(),
    );
  }

  execute(command: PlanningCommand): void | Promise<void> {
    const { action, payload: data } = command;
    switch (action) {
      case "planning.create": {
        const { id, inputs } = data;
        if (inputs.sources.some((source) => source.locator === "selected-workspace"))
          throw new WorkspaceRejection("Invalid selected project paths");
        const projectSource = this.#projectSource(data);
        const session = new PlanningSession(
          id,
          projectSource ? { ...inputs, sources: [...inputs.sources, projectSource] } : inputs,
        );
        return this.#replacePlan(session, projectSource);
      }
      case "planning.fromPullRequest":
        return this.#fromPullRequest(data);
      case "planning.fromEvaluation":
        return this.#fromEvaluation(data);
      case "planning.preview":
        return this.#preview(data);
      case "planning.generate":
        return this.#generate(data);
      case "planning.dismissPreview": {
        const pending = this.#disclosure;
        if (
          !pending ||
          pending.identity !== data.identity ||
          (data.requestId !== undefined && pending.requestId !== data.requestId)
        )
          throw new WorkspaceRejection("Disclosure preview does not match");
        this.#disclosure = undefined;
        this.deps.emit("disclosure", "authorization", "denied");
        return;
      }
      case "planning.authorize": {
        const pending = this.#disclosure;
        const model = this.deps.requireModel();
        if (!pending || pending.identity !== data.identity || pending.requestId !== null)
          throw new WorkspaceRejection("Disclosure preview does not match");
        const requestId = approvalRequestId(data);
        unwrap(this.requirePlan().authorizeModelDisclosure(model.model, pending.identity));
        pending.requestId = requestId;
        this.deps.emit("disclosure", "authorization", "allowed");
        return;
      }
      case "planning.stop": {
        if (!this.#active)
          throw new WorkspaceRejection("No planning operation is running", "no_active_planning");
        if (this.#active.run.identity !== data.identity)
          throw new WorkspaceRejection("No matching planning run to stop");
        const generation = ++this.#generation;
        this.#plan?.session.revokeModelDisclosure();
        this.#checkGeneration(generation);
        this.#stopRun();
        return;
      }
      case "planning.confirm": {
        unwrap(
          this.requirePlan().confirm(data.identity, data.revision, `local:confirm:${randomUUID()}`),
        );
        // A started observer can confirm the previous draft before generate has
        // consumed its grant. The accepted decision supersedes that revision.
        const generation = ++this.#generation;
        this.#disclosure = undefined;
        this.#stopRun();
        this.#checkGeneration(generation);
        this.deps.invalidateChat();
        this.deps.emit("planning", "authorization", "allowed");
        return;
      }
      case "planning.reject": {
        const plan = this.requirePlan();
        const review = plan.review();
        if (!review || review.identity !== data.identity || review.revision !== data.revision)
          throw new WorkspaceRejection("Plan identity or revision does not match");
        const generation = ++this.#generation;
        this.deps.revokeExecutionProposal("reject");
        this.#checkGeneration(generation);
        const ref = `local:reject:${randomUUID()}`;
        unwrap(review.status === "confirmed" ? plan.revoke(ref) : plan.invalidate(ref));
        this.#checkGeneration(generation);
        this.#disclosure = undefined;
        this.#stopRun();
        this.#checkGeneration(generation);
        this.deps.invalidateChat();
        this.deps.emit("planning", "authorization", "denied");
        return;
      }
      default:
        action satisfies never;
    }
  }
}
