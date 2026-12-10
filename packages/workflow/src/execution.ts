import { isAbsolute } from "node:path";
import { isVerifiedCalibration, type ProgramChecker } from "@lorelum/judge";
import {
  type Identity,
  identityOf,
  snapshot,
  validateWorkflowAuthorization,
  type WorkflowAuthorization,
  type WorkflowPermission,
  type WorkflowPlan,
  type WorkflowRecordChain,
} from "@lorelum/judge-protocol";
import type {
  ModelPort,
  ModelRequest,
  SandboxPort,
  SandboxRunResult,
} from "@lorelum/judge-runtime";
import type {
  EvidenceDetailReport,
  EvidenceLifecycleEvent,
  EvidenceReviewInput,
  EvidenceReviewResult,
} from "./evidence-review.js";
import type { ImplementationReasonCode } from "./execution-failure.js";
import { safePath } from "./execution-paths.js";
import {
  type CapturedWorkspace,
  capturePermissionRecord,
  captureVerificationRecord,
} from "./execution-records.js";
import { type ApprovedReview, runImplementation } from "./execution-runner.js";
import type { PlanningSession } from "./session.js";
import {
  closeWorkspaceReview,
  transferWorkspaceReview,
  type WorkspaceCandidateReview,
} from "./workspace.js";

/** Host observations contain no model response, candidate bytes or sandbox output. */
export interface ExecutionLifecycleEvent {
  readonly kind:
    | EvidenceLifecycleEvent["kind"]
    | "model"
    | "read"
    | "write"
    | "command"
    | "unknown"
    | "terminal";
  readonly id: string;
  readonly stage: EvidenceLifecycleEvent["stage"];
  readonly status: EvidenceLifecycleEvent["status"];
  readonly reason?:
    | "revoked"
    | "expired"
    | "permission_denied"
    | "precondition_changed"
    | "budget_exceeded"
    | "error";
  readonly path?: string;
  readonly commandIndex?: number;
}

export interface ExecutionCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
}
export interface ExecutionLimits {
  readonly totalTimeMs: number;
  readonly commandTimeMs: number;
  readonly modelCalls: number;
  readonly actions: number;
  readonly commands: number;
  readonly outputBytes: number;
}
export interface ExecutionPermission {
  readonly planIdentity: Identity;
  readonly planRevision: number;
  readonly workspaceIdentity: string;
  readonly readPaths: readonly string[];
  /** Scope granted to sandboxed commands, distinct from model file reads. */
  readonly commandReadPaths: readonly string[];
  readonly writePaths: readonly string[];
  /** Directories that approved commands may modify, independently of model writePaths. */
  readonly writablePaths: readonly string[];
  readonly commands: readonly ExecutionCommand[];
  /** Explicit host disclosure decisions: plan, file-content and command-output. */
  readonly disclosures: readonly ("plan" | "file-content" | "command-output" | "review")[];
  /** Host-displayed recipient identity; the model object is independently bound at authorization. */
  readonly modelRecipient: string;
  readonly limits: ExecutionLimits;
  readonly expiresAt: number;
  readonly isolation: "bubblewrap-no-network";
  readonly verificationIdentity?: Identity;
}
export interface ExecutionProposal {
  readonly permission: ExecutionPermission;
  readonly identity: Identity;
}
export interface ExecutionUsage {
  totalTimeMs: number;
  commandTimeMs: number;
  modelCalls: number;
  actions: number;
  commands: number;
  outputBytes: number;
}
export type ExecutionObservation =
  | {
      readonly type: "read";
      readonly path: string;
      readonly identity: string;
      readonly content: string;
    }
  | { readonly type: "write"; readonly path: string; readonly identity: string }
  | ({ readonly type: "command"; readonly index: number } & SandboxRunResult);

export type ExecutionDiff =
  | { readonly status: "available"; readonly text: string }
  | { readonly status: "unavailable"; readonly reason: string };

export type { ImplementationReasonCode } from "./execution-failure.js";

type ImplementationOutcome =
  | { readonly status: "completed"; readonly reasonCode: null }
  | {
      readonly status: "failed" | "cancelled" | "timed_out";
      readonly reasonCode: ImplementationReasonCode;
    };

export type ImplementationResult = ImplementationOutcome & {
  /** Local diagnostic detail; use reasonCode for reporting the stop cause. */
  readonly reason: string;
  readonly workspaceRoot: string | null;
  /** Bound cleanup for the stopped private workspace, when one was created. */
  readonly removeWorkspace: (() => Promise<void>) | null;
  readonly usage: ExecutionUsage;
  readonly observations: readonly ExecutionObservation[];
  readonly diff: ExecutionDiff;
  readonly evidence?: EvidenceReviewResult;
  readonly records?: WorkflowRecordChain;
  readonly detailReport?: EvidenceDetailReport;
};
export interface ImplementationOptions {
  readonly model: ModelPort;
  readonly sandbox: SandboxPort;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly onEvent?: (event: ExecutionLifecycleEvent) => void;
  /** Open the exact call's disclosure preview before its proposed event. False stops the run. */
  readonly authorizeModelCall?: (id: string, request: ModelRequest) => Promise<boolean>;
}
export interface VerificationConfiguration {
  readonly checks: EvidenceReviewInput["checks"];
  readonly review: EvidenceReviewInput["review"];
}

/** Identity of the exact check and judge configuration presented for host approval. */
export function verificationIdentity(configuration: VerificationConfiguration): Identity {
  const gate = configuration.review.gate;
  return id({
    checks: configuration.checks,
    input: configuration.review.input,
    ...(gate === undefined
      ? {}
      : {
          gate: {
            ...gateData(gate),
            ...(gate.calibration === undefined ? {} : { calibration: gate.calibration }),
          },
        }),
  });
}
function gateData(gate: NonNullable<VerificationConfiguration["review"]["gate"]>) {
  return {
    id: gate.id,
    taskClass: gate.taskClass,
    evidenceShape: gate.evidenceShape,
    policy: gate.policy,
    ...(gate.locale === undefined ? {} : { locale: gate.locale }),
  };
}
function freezeData<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
  return value;
}
function immutableCopy<T>(value: T): T {
  return freezeData(snapshot(value) as T);
}
function copyVerification(value: VerificationConfiguration): VerificationConfiguration {
  const { input, gate, ports } = value.review;
  const calibration = gate?.calibration;
  // The judge authenticates a verified (deeply frozen) calibration by object identity.
  const copiedCalibration = isVerifiedCalibration(calibration)
    ? calibration
    : immutableCopy(calibration);
  return {
    checks: immutableCopy(value.checks),
    review: {
      input: immutableCopy(input),
      ports: Object.freeze({ ...ports }),
      ...(gate === undefined
        ? {}
        : {
            gate: Object.freeze({
              ...immutableCopy(gateData(gate)),
              ...(copiedCalibration === undefined ? {} : { calibration: copiedCalibration }),
            }),
          }),
    },
  };
}
function id(value: unknown): Identity {
  const result = identityOf("workflow-host-permission/v1", value);
  if (!result.ok) throw new Error("Cannot identify permission");
  return result.identity;
}
function validateCommandShape(permission: ExecutionPermission): void {
  const commands = Object.getOwnPropertyDescriptor(permission, "commands");
  if (!commands || !("value" in commands) || !Array.isArray(commands.value))
    throw new Error("Commands must be an explicit data array");
  for (const command of commands.value) {
    if (!command || typeof command !== "object" || Array.isArray(command))
      throw new Error("Invalid approved command");
    const keys = Reflect.ownKeys(command);
    if (
      keys.length !== 3 ||
      keys.some((key) => typeof key !== "string" || !["executable", "args", "cwd"].includes(key))
    )
      throw new Error("Approved command contains unknown fields");
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(command, key);
      if (!descriptor || !("value" in descriptor))
        throw new Error("Approved command fields must be data");
    }
    const args = Object.getOwnPropertyDescriptor(command, "args")?.value;
    if (!Array.isArray(args) || Reflect.ownKeys(args).length !== args.length + 1)
      throw new Error("Approved command args must be a dense data array");
    for (let index = 0; index < args.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(args, String(index));
      if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string")
        throw new Error("Approved command args must be strings");
    }
  }
}
function validate(permission: ExecutionPermission): void {
  if (
    !Number.isSafeInteger(permission.planRevision) ||
    permission.planRevision < 1 ||
    !Number.isSafeInteger(permission.expiresAt) ||
    permission.expiresAt <= Date.now() ||
    permission.isolation !== "bubblewrap-no-network" ||
    !permission.modelRecipient.trim()
  )
    throw new Error("Invalid or expired permission");
  const limitNames = [
    "totalTimeMs",
    "commandTimeMs",
    "modelCalls",
    "actions",
    "commands",
    "outputBytes",
  ] as const;
  if (Object.keys(permission.limits).length !== limitNames.length)
    throw new Error("Unsupported or missing limits");
  for (const name of limitNames) {
    const value = permission.limits[name];
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error("All supported limits must be positive safe integers");
  }
  for (const path of [
    ...permission.readPaths,
    ...permission.writePaths,
    ...permission.writablePaths,
  ]) {
    if (!safePath(path)) throw new Error("Invalid authorized path");
  }
  if (permission.commandReadPaths.some((path) => !safePath(path, true)))
    throw new Error("Invalid command read path");
  for (const command of permission.commands) {
    if (
      Object.keys(command).length !== 3 ||
      Object.keys(command).some((key) => !["executable", "args", "cwd"].includes(key)) ||
      typeof command.executable !== "string" ||
      command.executable.includes("\0") ||
      /[\r\n]/.test(command.executable) ||
      typeof command.cwd !== "string" ||
      !isAbsolute(command.executable) ||
      !safePath(command.cwd, true) ||
      !Array.isArray(command.args) ||
      command.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))
    ) {
      throw new Error("Invalid approved command");
    }
  }
  if (
    permission.disclosures.some(
      (item) => !["plan", "file-content", "command-output", "review"].includes(item),
    )
  )
    throw new Error("Unsupported disclosure");
}
interface Proposal extends ExecutionProposal {
  readonly plan: WorkflowPlan;
  readonly record: WorkflowPermission;
  readonly verification: VerificationConfiguration | undefined;
}

type SessionState =
  | { readonly phase: "empty" }
  | { readonly phase: "closed" }
  | { readonly phase: "proposed"; readonly proposal: Proposal }
  | {
      readonly phase: "approved";
      readonly proposal: Proposal;
      readonly recipient: ModelPort;
      readonly review: ApprovedReview;
      readonly authorization: WorkflowAuthorization;
    }
  | { readonly phase: "used"; readonly controller: AbortController };

function bindReview(
  verification: VerificationConfiguration | undefined,
  model: ModelPort,
  checker?: ProgramChecker,
): ApprovedReview {
  if (!verification) {
    if (checker !== undefined) throw new Error("Checker is not authorized for this review method");
    return { kind: "none" };
  }
  const { input, ports, gate } = verification.review;
  const data = {
    checks: verification.checks,
    input,
    ...(gate === undefined ? {} : { gate }),
    ...(ports.clock === undefined ? {} : { clock: ports.clock }),
    ...(ports.nextId === undefined ? {} : { nextId: ports.nextId }),
  };
  if (input.method.kind === "program") {
    if (!checker || ports.checker !== checker || ports.model !== undefined)
      throw new Error("Program checker requires explicit authorization of the exact checker");
    return { kind: "program", ...data, checker };
  }
  if (checker !== undefined || ports.checker !== undefined || ports.model !== model)
    throw new Error("Review configuration or disclosure not authorized");
  return { kind: "llm", ...data };
}

/** Host-owned, single-use permission. Serialized proposals are never capabilities. */
export class ControlledExecutionSession {
  readonly #plan: PlanningSession;
  readonly #review: WorkspaceCandidateReview;
  readonly #workspaceRecord: CapturedWorkspace;
  #state: SessionState = { phase: "empty" };
  constructor(plan: PlanningSession, workspace: WorkspaceCandidateReview) {
    this.#plan = plan;
    const owned = transferWorkspaceReview(workspace);
    this.#review = owned.review;
    this.#workspaceRecord = owned.record;
  }
  propose(
    permission: ExecutionPermission,
    verification?: VerificationConfiguration,
  ): ExecutionProposal {
    if (this.#state.phase === "used" || this.#state.phase === "closed")
      throw new Error("Execution session is single-use");
    validateCommandShape(permission);
    const copy = immutableCopy(permission);
    if (Object.hasOwn(copy, "schema") || Object.hasOwn(copy, "verification"))
      throw new TypeError("Permission contains unknown fields");
    validate(copy);
    const copiedVerification = verification ? copyVerification(verification) : undefined;
    if (
      (copiedVerification ? verificationIdentity(copiedVerification) : undefined) !==
      copy.verificationIdentity
    )
      throw new Error("Verification configuration does not match permission");
    const plan = this.#plan.review();
    if (
      copy.workspaceIdentity !== this.#review.identity ||
      !plan?.eligible ||
      plan.identity !== copy.planIdentity ||
      plan.revision !== copy.planRevision
    )
      throw new Error("Plan or workspace is not current");
    const record = capturePermissionRecord(
      copy,
      this.#workspaceRecord.identity,
      copiedVerification ? captureVerificationRecord(copiedVerification) : null,
    );
    if (record.verification) {
      const planIds = new Set(plan.plan.checks.map(({ id }) => id));
      const { checks } = record.verification; // The permission record guarantees unique IDs.
      if (checks.some(({ id }) => !planIds.has(id)))
        throw new TypeError("Verification configuration references an unknown plan check");
      if (checks.length !== planIds.size)
        throw new TypeError("Verification checks do not match the confirmed plan");
    }
    const proposal = { permission: copy, identity: id(copy) };
    const receipt = structuredClone(proposal);
    this.#state = {
      phase: "proposed",
      proposal: { ...proposal, plan: plan.plan, record, verification: copiedVerification },
    };
    return receipt;
  }
  /** Only a trusted host may call this after an independent explicit user decision. */
  authorize(
    identity: Identity,
    recipient: ModelPort,
    decisionRef: string,
    checker?: ProgramChecker,
  ): void {
    const state = this.#state;
    if (
      (state.phase !== "proposed" && state.phase !== "approved") ||
      state.proposal.identity !== identity
    )
      throw new Error("Permission identity mismatch");
    const { proposal } = state;
    if (!decisionRef.trim()) throw new Error("A real user decision reference is required");
    this.#state = { phase: "proposed", proposal };
    validate(proposal.permission);
    const checked = validateWorkflowAuthorization({
      ...proposal.record,
      decision: "approved",
      decisionRef,
    });
    if (!checked.ok)
      throw new TypeError(`Invalid authorization: ${JSON.stringify(checked.issues)}`);
    if (!this.#plan.isEligible(proposal.permission.planIdentity, proposal.permission.planRevision))
      throw new Error("Plan is no longer eligible");
    const review = bindReview(proposal.verification, recipient, checker);
    this.#state = { phase: "approved", proposal, recipient, authorization: checked.value, review };
  }
  revoke(): void {
    if (this.#state.phase === "used") this.#state.controller.abort();
    else if (this.#state.phase !== "closed") this.#state = { phase: "empty" };
  }
  /** Dispose of an abandoned session. A running implementation owns its reader until it stops. */
  async close(): Promise<void> {
    if (this.#state.phase === "used") {
      this.#state.controller.abort();
      return;
    }
    this.#state = { phase: "closed" };
    await closeWorkspaceReview(this.#review);
  }
  async implement(options: ImplementationOptions): Promise<ImplementationResult> {
    const { model, sandbox, runId, signal, onEvent, authorizeModelCall } = options;
    const state = this.#state;
    if (state.phase !== "approved" || model !== state.recipient)
      throw new Error("Independent permission and matching disclosure recipient required");
    const controller = new AbortController();
    this.#state = { phase: "used", controller };
    return runImplementation({
      permission: state.proposal.permission,
      plan: state.proposal.plan,
      authorization: state.authorization,
      review: state.review,
      session: this.#plan,
      workspace: this.#review,
      workspaceRecord: this.#workspaceRecord,
      controller,
      options: {
        model,
        sandbox,
        runId,
        signal,
        ...(onEvent === undefined ? {} : { onEvent }),
        ...(authorizeModelCall === undefined ? {} : { authorizeModelCall }),
      },
    });
  }
}
