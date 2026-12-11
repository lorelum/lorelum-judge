import type { WorkflowSessionEvent } from "@lorelum/judge-protocol";
import type { ModelGenerationConfig, ModelPort } from "@lorelum/judge-runtime";
import type { ObservedModelPort } from "./model.js";
import { WorkspaceRejection } from "./workspace-contract.js";

export type HostModel = {
  readonly endpoint: string;
  readonly apiKey?: string;
  readonly config: ModelGenerationConfig;
};
export type ConfiguredSelection = {
  readonly mode: "configured";
  readonly selectionId: string;
  readonly recipient: string;
  readonly model: ObservedModelPort;
  readonly fastReviewModel?: ObservedModelPort;
  readonly config: ModelGenerationConfig;
  readonly endpoint: string;
  readonly offline?: never;
};
export type ModelSelection =
  | ConfiguredSelection
  | {
      readonly mode: "offline";
      readonly recipient: string;
      readonly model: ModelPort;
      readonly config?: never;
      readonly offline: { readonly targetPath: string; readonly replacement: string };
    };
export type ResetReason =
  | "modelChanged"
  | "workspaceChanged"
  | "planReplaced"
  | "pullRequestPlan"
  | "closed";
export type Emit = (
  kind: string,
  stage: string,
  status: string,
  internalId?: string,
  reason?: WorkflowSessionEvent["reason"],
  details?: { path?: string; commandIndex?: number },
) => void;

export function pathText(value: string): string {
  if (!value.length) throw new WorkspaceRejection("A nonempty path is required");
  if (!value.isWellFormed() || value.includes("\0"))
    throw new WorkspaceRejection("Invalid path encoding");
  if (/[\r\n]/.test(value)) throw new WorkspaceRejection("Project paths must not contain CR or LF");
  return value;
}
export function approvalRequestId(data: { identity: string; requestId: string }): string {
  const { requestId } = data;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) || requestId === data.identity)
    throw new WorkspaceRejection("Invalid approval request ID");
  return requestId;
}
