import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { release } from "node:os";
import { isAbsolute } from "node:path";
import type { ProgramChecker } from "@lorelum/judge";
import { identityOf, type WorkflowSessionEvent } from "@lorelum/judge-protocol";
import type { ModelRequest } from "@lorelum/judge-runtime";
import {
  closeWorkspaceReview,
  discoverWorkspace,
  type ExecutionPermission,
  type ImplementationResult,
  type PlanningSession,
  type VerificationConfiguration,
  verificationIdentity,
  workflowCandidateEvidenceId,
  workflowCheckEvidenceId,
  workflowEvidenceView,
} from "@lorelum/judge-workflow";
import {
  describeEndpoint,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  PROVIDER_ADAPTER_VERSION,
  PROVIDER_LABEL,
} from "@lorelum/provider-openai-compatible";
import { createBubblewrapSandbox } from "@lorelum/runtime-bubblewrap";
import {
  type ConfiguredSelection,
  type Emit,
  type ModelSelection,
  pathText,
  type ResetReason,
} from "./controller-context.js";
import { ExecutionOwnership } from "./execution-ownership.js";
import type { ActionPayloads, WorkspaceCommand } from "./workspace-actions.js";
import {
  type ExecutionResultView,
  type ExecutionReviewStatus,
  WorkspaceRejection,
  type WorkspaceState,
} from "./workspace-contract.js";

type ExecutionCommand = Extract<
  WorkspaceCommand,
  { action: `execution.${string}` | `report.${string}` | "workspace.discover" }
>;
type Proposal = ActionPayloads["execution.propose"];

interface ExecutionDependencies {
  requirePlan(): PlanningSession;
  requireModel(): ModelSelection;
  planningRunning(): boolean;
  reviewRunning(): boolean;
  workspaceChanged(): void;
  guardModelRequest(request: ModelRequest): void;
  actionId(kind: string, internalId: string): string;
  emit: Emit;
}

function workspacePath(value: string): string {
  const root = pathText(value);
  if (!/^[A-Za-z]:[\\/]/.test(root)) return root;
  if (process.platform !== "linux" || !/microsoft/i.test(release()))
    throw new WorkspaceRejection("Windows paths require WSL and wslpath");
  try {
    const output = execFileSync("wslpath", ["-u", root], { timeout: 5000, maxBuffer: 65536 });
    // wslpath runs on Linux: strip its LF terminator, not path whitespace.
    const converted = new TextDecoder("utf-8", { fatal: true }).decode(output).replace(/\n$/, "");
    if (converted.startsWith("/")) return converted;
  } catch {
    // Never include process errors or the supplied path in diagnostics.
  }
  throw new WorkspaceRejection("Windows path could not be converted by wslpath");
}

function offlineVerification(
  plan: PlanningSession,
  offline: Extract<ModelSelection, { mode: "offline" }>["offline"],
  { permission, verification: { checks, review } }: Proposal,
): VerificationConfiguration {
  if (review !== undefined)
    throw new WorkspaceRejection("Offline review uses only the fixed local checker");
  if (
    permission.readPaths.length !== 1 ||
    permission.readPaths[0] !== offline.targetPath ||
    !permission.disclosures.includes("file-content")
  )
    throw new WorkspaceRejection(
      "Offline review requires file-content disclosure for exactly the selected file",
    );
  if (checks.length !== 1)
    throw new WorkspaceRejection("Offline review requires exactly one independent check");
  const checkId = checks[0]!.id;
  const fileEvidenceId = workflowCandidateEvidenceId(offline.targetPath);
  const checkEvidenceId = workflowCheckEvidenceId(checkId);
  const checker: ProgramChecker = ({ evidence, signal }) => {
    signal.throwIfAborted();
    const view = workflowEvidenceView(evidence);
    const candidate = view.candidate(offline.targetPath);
    const check = view.check(checkId);
    const verdict =
      !candidate || !check || candidate.candidateIdentity !== check.candidateIdentity
        ? "insufficient"
        : candidate.content === offline.replacement && check.result.status === "passed"
          ? "met"
          : "unmet";
    return {
      verdicts: [
        {
          schema: "lorelum.judge.verdict/v1",
          criterionId: "offline-result",
          verdict,
          evidenceIds: verdict === "insufficient" ? [] : [fileEvidenceId, checkEvidenceId],
        },
      ],
    };
  };
  return {
    checks,
    review: {
      input: {
        definition: {
          schema: "lorelum.judge.measurement-definition/v2",
          id: "offline-replacement-review",
          criteria: [
            {
              schema: "lorelum.judge.criterion/v1",
              id: "offline-result",
              kind: "contract",
              description:
                "Selected file exactly matches the supplied replacement and the independent check passes",
              mandatory: true,
              source: { origin: "contract", ref: "offline-replacement" },
              anchors: [
                { verdict: "met", description: "Both observations are satisfied" },
                { verdict: "unmet", description: "An observation is not satisfied" },
              ],
              evidence: [
                { evidenceId: fileEvidenceId, role: "primary" },
                { evidenceId: checkEvidenceId, role: "primary" },
              ],
            },
          ],
          metadata: [
            {
              criterionId: "offline-result",
              role: "decisive",
              covers: [],
              appliesTo: [plan.review()?.plan.task.taskClass ?? "code"],
            },
          ],
        },
        method: { kind: "program", checker: { id: "local-offline-replacement", version: "1" } },
      },
      ports: { checker },
    },
  };
}

function configuredVerification(
  plan: PlanningSession,
  model: ConfiguredSelection,
  { checks, review }: Proposal["verification"],
): VerificationConfiguration {
  const { model: name, ...decoding } = model.config;
  const method = {
    kind: "llm" as const,
    provider: {
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      adapterVersion: PROVIDER_ADAPTER_VERSION,
    },
    endpointIdentity: describeEndpoint(model.endpoint).identity,
    model: { provider: PROVIDER_LABEL, name },
    ...(Object.keys(decoding).length ? { decoding } : {}),
  };
  const planned = plan.review()?.plan;
  if (!planned || checks.length === 0)
    throw new WorkspaceRejection("At least one approved check is required");
  const input = review?.input ?? {};
  if (input.method !== undefined) {
    const requested = identityOf("local-review-method/v1", input.method);
    const actual = identityOf("local-review-method/v1", method);
    if (!requested.ok || !actual.ok || requested.identity !== actual.identity)
      throw new WorkspaceRejection("Review method differs from the host model");
  }
  const definition = input.definition ?? {
    schema: "lorelum.judge.measurement-definition/v2",
    id: "approved-checks-review",
    criteria: checks.map(({ id }, index) => ({
      schema: "lorelum.judge.criterion/v1",
      id: `check-criterion-${index + 1}`,
      kind: "contract",
      description: `Independent check ${id} passes`,
      mandatory: true,
      source: { origin: "contract", ref: id },
      anchors: [
        { verdict: "met", description: "The independent check passed" },
        { verdict: "unmet", description: "The independent check failed" },
      ],
      evidence: [{ evidenceId: workflowCheckEvidenceId(id), role: "primary" }],
    })),
    metadata: checks.map((_, index) => ({
      criterionId: `check-criterion-${index + 1}`,
      role: "decisive",
      covers: [],
      appliesTo: [planned.task.taskClass],
    })),
  };
  return {
    checks,
    review: {
      input: { ...input, definition, method },
      ports: { model: model.model },
      ...(review?.gate === undefined ? {} : { gate: review.gate }),
    },
  };
}

function projectResult(
  identity: string,
  result: ImplementationResult,
  permission: ExecutionPermission,
  observedReviewStatus: ExecutionReviewStatus,
): ExecutionResultView {
  const source = result.records?.report;
  const evidence = result.evidence;
  const review = evidence?.review;
  const reviewStatus = review?.ok
    ? review.value.completeness === "complete"
      ? "completed"
      : review.value.completeness
    : review
      ? "failed"
      : observedReviewStatus;
  const discloseOutput = permission.disclosures.includes("command-output");
  return {
    identity,
    status: result.status,
    reason: result.reasonCode,
    workspaceRoot: null,
    usage: result.usage,
    evidence: evidence
      ? {
          candidateIdentity: evidence.candidateIdentity,
          candidateEvidenceAvailable: evidence.candidateEvidenceAvailable,
          checks: evidence.checks.map(({ spec, result: observation, errorCode }) => ({
            spec,
            result: {
              ...observation,
              stdout: discloseOutput ? observation.stdout : null,
              stderr: discloseOutput ? observation.stderr : null,
            },
            error: errorCode ?? null,
          })),
          review: review?.ok ? review : null,
          gate: evidence.gate?.ok ? evidence.gate : null,
          completeness: evidence.completeness,
          enforcement: evidence.enforcement,
          stopReason: evidence.stopReasonCode,
          reviewStatus,
          gateStatus:
            evidence.gate === null ? "unavailable" : evidence.gate.ok ? "completed" : "failed",
          usage: evidence.usage,
        }
      : null,
    report: {
      candidateIdentity: source?.candidateIdentity ?? null,
      quality: result.detailReport?.quality ?? "unknown",
      checks: evidence?.completeness ?? source?.checks ?? "incomplete",
      enforcement: source?.enforcement ?? "unknown",
      diff: null,
      diffUnavailable:
        result.diff.status === "available"
          ? "Explicit local diff reveal required"
          : "Candidate diff unavailable",
    },
  };
}

export class ExecutionController {
  readonly resources = new ExecutionOwnership();
  #sandboxAvailable: boolean | null = null;
  #workspaceVersion = 0;

  constructor(private readonly deps: ExecutionDependencies) {}

  view() {
    const workspace = this.resources.workspace;
    return {
      workspace,
      executionDisclosure: this.resources.disclosure,
      execution: this.resources.view(),
      diagnostics: {
        platform: process.platform,
        secureDiscovery: workspace ? "passed" : "not_checked",
        bubblewrap:
          this.#sandboxAvailable === null
            ? "not_checked"
            : this.#sandboxAvailable
              ? "present"
              : "unavailable",
        isolation: "not_checked_until_execution",
      } satisfies WorkspaceState["diagnostics"],
    };
  }

  reset(reason: ResetReason): void {
    this.#workspaceVersion++;
    if (reason === "workspaceChanged" || reason === "closed") {
      this.#sandboxAvailable = null;
      this.resources.replaceWorkspace();
    } else {
      this.resources.abandonExecution();
    }
  }

  revokeProposal(reason: "generate" | "reject"): void {
    if (reason === "generate") this.#workspaceVersion++;
    this.resources.revokeProposalRetainingUnusedSource();
  }

  close(): Promise<void> {
    return this.resources.close();
  }

  flush(): Promise<void[]> | undefined {
    return this.resources.pendingCleanup();
  }

  async #discover({ root: path, exclusions }: ActionPayloads["workspace.discover"]): Promise<void> {
    const root = workspacePath(path);
    this.deps.workspaceChanged();
    const version = this.#workspaceVersion;
    if (!isAbsolute(root)) throw new WorkspaceRejection("Project root must be absolute");
    const review = await discoverWorkspace(root, exclusions).catch(() => {
      throw new WorkspaceRejection(
        "Workspace discovery failed: check the Git project root, index and exclusions",
      );
    });
    const sandboxAvailable =
      version === this.#workspaceVersion &&
      process.platform === "linux" &&
      (await access("/usr/bin/bwrap").then(
        () => true,
        () => false,
      ));
    if (version !== this.#workspaceVersion) {
      await closeWorkspaceReview(review);
      throw new WorkspaceRejection("Workspace discovery was superseded");
    }
    this.#sandboxAvailable = sandboxAvailable;
    this.resources.replaceWorkspace(review);
    this.deps.emit("workspace", "result", "completed");
  }

  #propose(data: Proposal): void {
    const plan = this.deps.requirePlan();
    const model = this.deps.requireModel();
    if (!this.resources.workspace) throw new WorkspaceRejection("Discover a workspace first");
    if (!this.#sandboxAvailable) throw new WorkspaceRejection("Linux bubblewrap is unavailable");
    if (this.resources.running || this.deps.planningRunning())
      throw new WorkspaceRejection("Another background operation is running");
    const { permission } = data;
    if (permission.modelRecipient !== model.recipient)
      throw new WorkspaceRejection("Model recipient does not match selected model");
    const verification =
      model.mode === "offline"
        ? offlineVerification(plan, model.offline, data)
        : configuredVerification(plan, model, data.verification);
    const identity = verificationIdentity(verification);
    if (
      permission.verificationIdentity !== undefined &&
      permission.verificationIdentity !== identity
    )
      throw new WorkspaceRejection("Verification identity does not match configuration");
    this.resources.propose(
      plan,
      { ...permission, verificationIdentity: identity },
      verification,
      data.replaces,
    );
    this.deps.emit("execution", "proposed", "proposed");
  }

  async #implement(identity: string): Promise<void> {
    if (this.deps.reviewRunning())
      throw new WorkspaceRejection("Another background operation is running");
    const model = this.deps.requireModel();
    const run = this.resources.start(identity);
    const permission = run.receipt.proposal.permission;
    const runId = randomUUID();
    this.deps.emit("execution", "started", "started");
    let terminalReason: WorkflowSessionEvent["reason"] = null;
    let terminalStatus: string | undefined;
    let observedReviewStatus: ExecutionReviewStatus = "unavailable";
    try {
      const result = await run.source.session.implement({
        model: model.model,
        sandbox: createBubblewrapSandbox(),
        runId,
        signal: run.controller.signal,
        ...(model.mode === "configured"
          ? {
              authorizeModelCall: (id: string, request: ModelRequest) => {
                this.deps.guardModelRequest(request);
                return this.resources.requestDisclosure(
                  run,
                  {
                    identity: this.deps.actionId("model", `${runId}:${id}`),
                    recipient: model.recipient,
                    request: { messages: request.messages, config: request.config ?? model.config },
                  },
                  request.signal,
                );
              },
            }
          : {}),
        onEvent: (event) => {
          if (event.kind === "terminal") {
            terminalReason = event.reason ?? null;
            terminalStatus = event.status;
            return;
          }
          if (
            event.kind === "review" &&
            event.stage === "result" &&
            (event.status === "completed" ||
              event.status === "failed" ||
              event.status === "cancelled")
          )
            observedReviewStatus = event.status;
          const details: { path?: string; commandIndex?: number } = {};
          if (
            event.path &&
            ((event.kind === "read" && permission.readPaths.includes(event.path)) ||
              (event.kind === "write" && permission.writePaths.includes(event.path)))
          )
            details.path = event.path;
          if (
            event.kind === "command" &&
            event.commandIndex !== undefined &&
            Number.isSafeInteger(event.commandIndex) &&
            event.commandIndex >= 0 &&
            event.commandIndex < permission.commands.length
          )
            details.commandIndex = event.commandIndex;
          this.deps.emit(
            event.kind,
            event.stage,
            event.status,
            `${runId}:${event.id}`,
            event.reason ?? null,
            details,
          );
        },
      });
      this.resources.finish(run, result, () =>
        projectResult(runId, result, permission, observedReviewStatus),
      );
      if (terminalStatus)
        this.deps.emit("terminal", "terminal", terminalStatus, undefined, terminalReason);
    } catch (error) {
      this.resources.fail(run, runId);
      const cancelled = run.controller.signal.aborted;
      this.deps.emit(
        "terminal",
        "terminal",
        cancelled ? "cancelled" : "failed",
        undefined,
        cancelled ? "revoked" : "error",
      );
      throw error;
    }
  }

  execute({ action, payload }: ExecutionCommand): void | Promise<void> {
    switch (action) {
      case "workspace.discover":
        return this.#discover(payload);
      case "execution.propose":
        return this.#propose(payload);
      case "execution.authorize":
        this.resources.authorize(
          payload.identity,
          this.deps.requireModel().model,
          payload.decisionRef,
        );
        this.deps.emit("execution", "authorization", "allowed");
        return;
      case "execution.run":
        return this.#implement(payload.identity);
      case "execution.disclosure.allow":
      case "execution.disclosure.deny":
        return this.resources.decideDisclosure(
          payload.identity,
          action === "execution.disclosure.allow",
        );
      case "execution.cancel": {
        const status = this.resources.cancel(payload.identity);
        this.deps.emit("execution", "authorization", "denied");
        if (status === "cancelled")
          this.deps.emit("terminal", "terminal", "cancelled", undefined, "revoked");
        return;
      }
      case "report.reveal":
        this.resources.reveal(payload.identity, payload.allowFullCandidateDiff === true);
        this.deps.emit("disclosure", "authorization", "allowed");
        return;
      default:
        action satisfies never;
    }
  }
}
