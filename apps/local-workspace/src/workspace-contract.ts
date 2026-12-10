import type {
  CodeEvaluationReport,
  CodeSuggestionReport,
  Identity,
  WorkflowDecision,
  WorkflowSessionEvent,
} from "@lorelum/judge-protocol";
import type { ModelGenerationConfig, ModelRequest } from "@lorelum/judge-runtime";
import type {
  EvidenceDetailReport,
  EvidenceReviewResult,
  ExecutionPermission,
  ImplementationResult,
  PlanningDisclosureRequest,
  PlanReview,
  VerificationConfiguration,
  WorkspaceCandidateReview,
} from "@lorelum/judge-workflow";
import type { ReviewMode } from "./formal-retry.js";
import type { ReviewTestState } from "./review-test.js";
import type { ReviewTrace } from "./review-trace.js";
import type { ReviewState } from "./review-validity.js";
import type { ActiveRuns } from "./task-stop.js";

export type Plan = PlanReview;
export type WorkspaceView = WorkspaceCandidateReview;
export type WorkflowEvent = WorkflowSessionEvent;
export type ChatMessage = { readonly role: "user" | "assistant"; readonly content: string };
export type AnalysisKind = "evaluation" | "suggestions";
export type AnalysisResult<T = CodeEvaluationReport | CodeSuggestionReport> = ReviewState<T>;
export type ReviewOperation = {
  id: number;
  kind: "github" | "model";
  label: string;
  startedAt: number;
  durationMs?: number;
  status: "running" | "completed" | "failed" | "cancelled";
  httpStatus?: number;
};
export type ReviewProgress = {
  startedAt: number;
  githubRequests: number;
  githubPending: number;
  modelRequests: number;
  modelPending: boolean;
  operations: ReviewOperation[];
  endedAt?: number;
};
export type ReviewTurn = {
  id: string;
  userText: string;
  kind: AnalysisKind;
  reviewMode: ReviewMode;
  trace?: ReviewTrace;
  canRetryFormal: boolean;
  retryOf?: string;
  savedPullHead?: string;
  progress: ReviewProgress;
  evaluation: (AnalysisResult<CodeEvaluationReport> & { identity: Identity | null }) | null;
  suggestions: AnalysisResult<CodeSuggestionReport> | null;
};
export type OrdinaryTurn = {
  id: string;
  selectionId: string;
  userText: string;
  reply: string | null;
  status: ReviewOperation["status"];
  progress: ReviewProgress;
};
export type VerificationView = {
  checks: VerificationConfiguration["checks"];
  review: Omit<VerificationConfiguration["review"], "ports">;
};
export type ExecutionReviewStatus =
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "not_started"
  | "unavailable";
type Check = EvidenceReviewResult["checks"][number];
type EvidenceView = Omit<
  EvidenceReviewResult,
  "checks" | "review" | "gate" | "stopReason" | "stopReasonCode"
> & {
  stopReason: EvidenceReviewResult["stopReasonCode"];
  checks: {
    spec: Check["spec"];
    result: Omit<Check["result"], "stdout" | "stderr"> & {
      stdout: string | null;
      stderr: string | null;
    };
    error: NonNullable<Check["errorCode"]> | null;
  }[];
  review: Extract<EvidenceReviewResult["review"], { ok: true }> | null;
  gate: Extract<EvidenceReviewResult["gate"], { ok: true }> | null;
  reviewStatus: ExecutionReviewStatus;
  gateStatus: "unavailable" | "completed" | "failed";
};
export type ExecutionResultView = {
  identity: string;
  status: ImplementationResult["status"];
  reason?: ImplementationResult["reasonCode"];
  workspaceRoot?: string | null;
  usage?: ImplementationResult["usage"];
  evidence: EvidenceView | null;
  report: {
    candidateIdentity: string | null;
    quality: EvidenceDetailReport["quality"];
    checks: EvidenceReviewResult["completeness"];
    enforcement: EvidenceReviewResult["enforcement"];
    diff: string | null;
    diffUnavailable: string | null;
  } | null;
};
export interface WorkspaceState {
  sessionId: string;
  sequence: number;
  workspace: WorkspaceView | null;
  reviewTest: ReviewTestState | null;
  diagnostics: {
    platform: string;
    secureDiscovery: "passed" | "not_checked";
    bubblewrap: "present" | "unavailable" | "not_checked";
    isolation: "not_checked_until_execution";
  };
  model:
    | {
        mode: "configured";
        recipient: string;
        config: ModelGenerationConfig;
        selectionId: string;
        fastReviewAvailable?: boolean;
      }
    | { mode: "offline"; recipient: string; config: null; selectionId?: never }
    | null;
  planningSessionIdentity: string | null;
  plan: Plan | null;
  planningRunning: boolean;
  activeRuns: ActiveRuns;
  disclosure: {
    identity: Identity;
    recipient: string;
    mode: "configured" | "offline";
    instructions: string;
    resolution?: WorkflowDecision;
    request: PlanningDisclosureRequest & { messages: ModelRequest["messages"] };
    authorized: boolean;
  } | null;
  chatDisclosure: {
    identity: string;
    recipient: string;
    mode: "configured";
    request: { messages: readonly ChatMessage[]; config: ModelGenerationConfig };
    authorized: boolean;
  } | null;
  executionDisclosure: {
    identity: string;
    recipient: string;
    request: { messages: ModelRequest["messages"]; config: ModelGenerationConfig };
  } | null;
  chat: { status: "idle" | "running" | "completed" | "failed" };
  evaluation: {
    status: AnalysisResult["status"];
    identity: Identity | null;
    reportId: CodeEvaluationReport["id"] | null;
    sourceIdentity: CodeEvaluationReport["sourceIdentity"] | null;
  } | null;
  reviewTurns: ReviewTurn[];
  chatTurns: OrdinaryTurn[];
  execution: {
    status: "idle" | "proposed" | "authorized" | "running" | ImplementationResult["status"];
    proposal: { identity: string; permission: ExecutionPermission } | null;
    verification: VerificationView | null;
    result: ExecutionResultView | null;
    diffAvailable: boolean;
    diffRevealed: boolean;
    previousResults: ExecutionResultView[];
    actions: { event: WorkflowEvent; path?: string; commandIndex?: number }[];
  };
}
export type WorkspaceErrorCode =
  | "invalid_command"
  | "no_active_planning"
  | "credential_disclosure_refused"
  | "rejected"
  | "unavailable";
export type ActionResult =
  | { ok: true; state: WorkspaceState; error?: never }
  | {
      ok: false;
      state: WorkspaceState;
      error: { kind: "rejected"; code: WorkspaceErrorCode; message: string };
    };

/** Only host-authored diagnostics cross the boundary. Never wrap an arbitrary exception's message. */
export class WorkspaceRejection extends Error {
  constructor(
    message: string,
    readonly code: WorkspaceErrorCode = "rejected",
  ) {
    super(message);
  }
}
