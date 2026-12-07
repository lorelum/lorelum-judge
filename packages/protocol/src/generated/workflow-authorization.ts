// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


export type WorkflowAuthorization = {
schema: "workflow-authorization/v1"
planIdentity: Identity
planRevision: number
workspaceIdentity: Identity
readPaths: Paths
writePaths: Paths
writablePaths: Paths
commandReadPaths: (".")[]
commands: {
executable: string
args: Args
cwd: ("." | string)
}[]
disclosures: Strings
modelRecipient: (string | null)
expiresAt: (string | null)
verificationIdentity: (string | null)
verification: (null | Verification)
isolation: string
limits: Limits
decision: ("approved" | "denied")
decisionRef: string
}
export type Identity = string
export type Paths = ("." | string)[]
export type Args = string[]
export type Strings = string[]
export type Count = number

export interface Verification {
schema: "workflow-verification/v1"
reviewConfigurationIdentity: (string | null)
checks: import("./workflow-check-spec.js").WorkflowCheckSpec[]
}
export interface Limits {
totalTimeMs: Count
commandTimeMs: Count
modelCalls: Count
actions: Count
commands: Count
outputBytes: Count
}
