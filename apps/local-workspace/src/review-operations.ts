import type { ReviewOperation, ReviewProgress } from "./workspace-contract.js";

export function beginOperation(
  progress: ReviewProgress,
  kind: ReviewOperation["kind"],
  label: string,
) {
  const operation: ReviewOperation = {
    id: progress.githubRequests + progress.modelRequests,
    kind,
    label,
    startedAt: Date.now(),
    status: "running",
  };
  if (progress.operations.length === 100) progress.operations.shift();
  progress.operations.push(operation);
  return operation;
}

export function finishOperation(
  operation: ReviewOperation,
  status: Exclude<ReviewOperation["status"], "running">,
) {
  if (operation.status !== "running") return;
  operation.status = status;
  operation.durationMs = Math.max(0, Date.now() - operation.startedAt);
}
