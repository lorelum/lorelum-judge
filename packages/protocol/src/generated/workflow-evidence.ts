// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


export type Identity = string

export interface WorkflowEvidence {
schema: "workflow-evidence/v1"
executionIdentity: Identity
candidateIdentity: (string | null)
checks: {
spec: import("./workflow-check-spec.js").WorkflowCheckSpec
result: import("./workflow-check-result.js").WorkflowCheckResult
}[]
}
