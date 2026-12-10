import { randomUUID } from "node:crypto";
import type { ProgramChecker } from "@lorelum/judge";
import type { Identity } from "@lorelum/judge-protocol";
import type { ModelPort } from "@lorelum/judge-runtime";
import {
  ControlledExecutionSession,
  closeWorkspaceReview,
  type ExecutionPermission,
  type ImplementationResult,
  type PlanningSession,
  type VerificationConfiguration,
  type WorkspaceCandidateReview,
} from "@lorelum/judge-workflow";
import type {
  ExecutionResultView,
  VerificationView,
  WorkspaceState,
  WorkspaceView,
} from "./workspace-contract.js";
import { WorkspaceRejection } from "./workspace-contract.js";

const MAX_PREVIOUS_RESULTS = 8;
const MAX_CANDIDATE_AGE_MS = 60 * 60 * 1000;

type Receipt = {
  proposal: NonNullable<WorkspaceState["execution"]["proposal"]>;
  verification: VerificationView;
};
type Source = { session: ControlledExecutionSession; inventory: WorkspaceView };
type Pending = { source: Source; receipt: Receipt } & (
  | { phase: "proposed"; permissionIdentity: Identity; checker: ProgramChecker | undefined }
  | { phase: "authorized" | "cancelled" }
);
type Disclosure = NonNullable<WorkspaceState["executionDisclosure"]>;
type Running = {
  phase: "running";
  source: Source;
  receipt: Receipt;
  controller: AbortController;
  disclosure?: { view: Disclosure; decide: (allowed: boolean) => void };
};
type Terminal = {
  phase: "terminal";
  receipt: Receipt;
  result: ExecutionResultView;
  diff: string | null;
  candidate?: { root: string; remove: () => Promise<void>; timer: NodeJS.Timeout };
};
type Phase =
  | { phase: "empty" }
  | { phase: "discovered"; reader: WorkspaceCandidateReview; inventory: WorkspaceView }
  | { phase: "retained"; source: Source }
  | Pending
  | Running
  | Terminal;

/** Own the pinned reader until it moves into the workflow. Once transferred, only its
 * ControlledExecutionSession may reuse it for the same plan or close it. */
export class ExecutionOwnership {
  #state: Phase = { phase: "empty" };
  readonly #previous: ExecutionResultView[] = [];
  readonly #cleanups = new Set<Promise<void>>();
  #cleanupError: unknown;

  get workspace(): WorkspaceView | null {
    const state = this.#state;
    return state.phase === "discovered"
      ? state.inventory
      : "source" in state
        ? state.source.inventory
        : null;
  }
  selectedPathsForNewPlan(
    paths: readonly string[] | undefined,
    expectedIdentity: string | undefined,
  ) {
    if (!paths?.length) return undefined;
    const workspace = this.workspace;
    if (
      !workspace ||
      expectedIdentity !== workspace.identity ||
      paths.some(
        (path) =>
          !workspace.candidates.some(
            (item) => item.path === path && item.status === "present" && !item.exclusionReason,
          ),
      )
    )
      throw new WorkspaceRejection("Invalid selected project paths");
    if (this.#state.phase !== "discovered")
      throw new WorkspaceRejection(
        "Rediscover the workspace before selecting project paths for a different plan",
      );
    return {
      id: "project-paths",
      kind: "reference" as const,
      locator: "selected-workspace",
      version: workspace.identity,
      content: JSON.stringify({
        paths: workspace.candidates
          .filter((item) => paths.includes(item.path))
          .map((item) => ({ path: item.path, contentIdentity: item.contentIdentity })),
      }),
      status: "available" as const,
    };
  }
  get running(): boolean {
    return this.#state.phase === "running";
  }
  get disclosure(): Disclosure | null {
    return this.#state.phase === "running" ? (this.#state.disclosure?.view ?? null) : null;
  }
  view(): Omit<WorkspaceState["execution"], "actions"> {
    const state = this.#state;
    const receipt = "receipt" in state ? state.receipt : null;
    const terminal = state.phase === "terminal" ? state : null;
    return {
      status:
        state.phase === "terminal"
          ? state.result.status
          : "receipt" in state
            ? state.phase
            : "idle",
      proposal: receipt?.proposal ?? null,
      verification: receipt?.verification ?? null,
      result: terminal
        ? { ...terminal.result, workspaceRoot: terminal.candidate?.root ?? null }
        : null,
      diffAvailable: terminal !== null && terminal.diff !== null,
      diffRevealed: terminal?.result.report?.diff != null,
      previousResults: this.#previous,
    };
  }
  #archive(result: ExecutionResultView): void {
    if (this.#previous.length === MAX_PREVIOUS_RESULTS) this.#previous.shift();
    this.#previous.push(result);
  }
  #release(work: Promise<void>): void {
    const cleanup = work.catch((error: unknown) => {
      this.#cleanupError ??= error;
    });
    this.#cleanups.add(cleanup);
    void cleanup.then(() => this.#cleanups.delete(cleanup));
  }
  pendingCleanup(): Promise<void[]> | undefined {
    if (this.#cleanups.size) return Promise.all(this.#cleanups);
    return undefined;
  }
  #releaseCandidate(terminal: Terminal): void {
    const candidate = terminal.candidate;
    if (!candidate) return;
    delete terminal.candidate;
    clearTimeout(candidate.timer);
    this.#release(candidate.remove());
  }

  /** Discard the transaction and close any transferred reader. A separately discovered
   * reader has not been bound to a plan and remains usable on a model/plan change. */
  abandonExecution(): void {
    const state = this.#state;
    if (state.phase === "empty" || state.phase === "discovered") return;
    this.#state = { phase: "empty" };
    if (state.phase === "terminal") {
      this.#releaseCandidate(state);
      this.#archive(state.result);
    } else {
      if (state.phase === "running") {
        state.disclosure?.decide(false);
        state.controller.abort();
      }
      this.#release(state.source.session.close());
    }
  }
  replaceWorkspace(review?: WorkspaceCandidateReview): void {
    this.abandonExecution();
    if (this.#state.phase === "discovered") this.#release(closeWorkspaceReview(this.#state.reader));
    if (!review) {
      this.#state = { phase: "empty" };
      return;
    }
    const { identity, root, rootIdentity, gitIdentity, candidates, directories } = review;
    this.#state = {
      phase: "discovered",
      reader: review,
      inventory: { identity, root, rootIdentity, gitIdentity, candidates, directories },
    };
  }
  /** Revise/withdraw a plan. A started implementation has
   * consumed its reader; an unstarted one can still re-propose for the same plan. */
  revokeProposalRetainingUnusedSource(): void {
    const state = this.#state;
    if (state.phase === "running" || state.phase === "terminal") this.abandonExecution();
    else if ("receipt" in state) {
      state.source.session.revoke();
      this.#state = { phase: "retained", source: state.source };
    }
  }
  propose(
    plan: PlanningSession,
    permission: ExecutionPermission,
    verification: VerificationConfiguration,
    replaces: string | undefined,
  ): void {
    const state = this.#state;
    const live =
      state.phase === "proposed" || state.phase === "authorized"
        ? state.receipt.proposal.identity
        : undefined;
    if (replaces !== live) throw new WorkspaceRejection("Permission identity mismatch");
    if (state.phase === "discovered") {
      const session = new ControlledExecutionSession(plan, state.reader);
      // Record the transfer even when the subsequent permission proposal is rejected.
      this.#state = { phase: "retained", source: { session, inventory: state.inventory } };
    }
    if (!("source" in this.#state) || this.#state.phase === "running")
      throw new WorkspaceRejection("Discover a workspace first");
    const { source } = this.#state;
    // Prepare the public receipt before committing the validated workflow proposal.
    // Both owners change synchronously; a rejected replacement leaves both grants alone.
    const identity = randomUUID();
    const {
      checks,
      review: { input, gate, ports },
    } = verification;
    const proposal = source.session.propose(permission, verification);
    this.#state = {
      phase: "proposed",
      source,
      permissionIdentity: proposal.identity,
      checker: ports.checker,
      receipt: {
        proposal: { identity, permission: proposal.permission },
        verification: { checks, review: { input, ...(gate === undefined ? {} : { gate }) } },
      },
    };
  }
  authorize(identity: string, recipient: ModelPort, decisionRef: string): void {
    const state = this.#state;
    if (state.phase !== "proposed") throw new WorkspaceRejection("No execution proposal");
    if (identity !== state.receipt.proposal.identity)
      throw new WorkspaceRejection("Permission identity mismatch");
    state.source.session.authorize(state.permissionIdentity, recipient, decisionRef, state.checker);
    this.#state = { phase: "authorized", source: state.source, receipt: state.receipt };
  }
  start(identity: string): Running {
    const state = this.#state;
    if (state.phase !== "authorized")
      throw new WorkspaceRejection("Execution has not been authorized");
    if (identity !== state.receipt.proposal.identity)
      throw new WorkspaceRejection("Permission identity mismatch");
    this.#state = {
      phase: "running",
      source: state.source,
      receipt: state.receipt,
      controller: new AbortController(),
    };
    return this.#state;
  }
  requestDisclosure(run: Running, view: Disclosure, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (this.#state !== run || run.controller.signal.aborted) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const decide = (allowed: boolean) => {
      signal.removeEventListener("abort", abort);
      delete run.disclosure;
      resolve(allowed);
    };
    const abort = () => decide(false);
    run.disclosure = { view, decide };
    signal.addEventListener("abort", abort, { once: true });
    return promise;
  }
  decideDisclosure(identity: string, allowed: boolean): void {
    const state = this.#state;
    const pending = state.phase === "running" ? state.disclosure : undefined;
    if (state.phase !== "running" || !pending || pending.view.identity !== identity)
      throw new WorkspaceRejection("Disclosure preview does not match");
    if (Date.now() >= state.receipt.proposal.permission.expiresAt) {
      pending.decide(false);
      throw new WorkspaceRejection("Disclosure preview does not match");
    }
    pending.decide(allowed);
  }
  cancel(identity: string): "stopping" | "cancelled" {
    const state = this.#state;
    if (
      state.phase !== "proposed" &&
      state.phase !== "authorized" &&
      !(state.phase === "running" && !state.controller.signal.aborted)
    )
      throw new WorkspaceRejection("No execution to cancel");
    if (identity !== state.receipt.proposal.identity)
      throw new WorkspaceRejection("Permission identity mismatch");
    if (state.phase === "running") {
      state.disclosure?.decide(false);
      state.controller.abort();
      state.source.session.revoke();
      return "stopping";
    }
    state.source.session.revoke();
    this.#state = { phase: "cancelled", source: state.source, receipt: state.receipt };
    return "cancelled";
  }
  finish(run: Running, result: ImplementationResult, project: () => ExecutionResultView): void {
    // Take responsibility for the bound disposer even if projection fails or the
    // run was replaced while the workflow was stopping.
    let remove = result.removeWorkspace;
    try {
      const projected = project();
      if (this.#state !== run) {
        this.#archive(projected);
        return;
      }
      const terminal: Terminal = {
        phase: "terminal",
        receipt: run.receipt,
        result: projected,
        diff: result.diff.status === "available" ? result.diff.text : null,
      };
      const remaining = Math.min(
        MAX_CANDIDATE_AGE_MS,
        run.receipt.proposal.permission.expiresAt - Date.now(),
      );
      if (remove && result.workspaceRoot && remaining > 0) {
        const timer = setTimeout(() => this.#releaseCandidate(terminal), remaining);
        timer.unref();
        terminal.candidate = { root: result.workspaceRoot, remove, timer };
        remove = null;
      }
      this.#state = terminal;
    } finally {
      if (remove) this.#release(remove());
    }
  }
  fail(run: Running, identity: string): void {
    const result: ExecutionResultView = {
      identity,
      status: run.controller.signal.aborted ? "cancelled" : "failed",
      report: null,
      evidence: null,
    };
    if (this.#state !== run) {
      this.#archive(result);
      return;
    }
    this.#release(run.source.session.close());
    this.#state = { phase: "terminal", receipt: run.receipt, result, diff: null };
  }
  reveal(identity: string, approved: boolean): void {
    const state = this.#state;
    if (!approved || state.phase !== "terminal" || state.diff === null || !state.result.report)
      throw new WorkspaceRejection("Explicit local diff approval is required");
    if (identity !== state.result.identity)
      throw new WorkspaceRejection("Report identity mismatch");
    state.result = {
      ...state.result,
      report: { ...state.result.report, diff: state.diff, diffUnavailable: null },
    };
  }
  async close(): Promise<void> {
    this.replaceWorkspace();
    await this.pendingCleanup();
    if (this.#cleanupError) throw this.#cleanupError;
  }
}
