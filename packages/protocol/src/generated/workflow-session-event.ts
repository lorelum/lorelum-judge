// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


export type WorkflowSessionEvent = ({
schema: "workflow-session-event/v1"
sessionId: OpaqueId
sequence: number
stage?: unknown
actionId?: unknown
actionKind?: unknown
status?: unknown
reason: ("revoked" | "expired" | "permission_denied" | "precondition_changed" | "budget_exceeded" | "unavailable" | "error" | "unknown" | null)
} & ({
stage: "proposed"
status: "proposed"
actionId: OpaqueId
actionKind: ActionKind
} | {
stage: "authorization"
status: ("allowed" | "denied")
actionId: OpaqueId
actionKind: ActionKind
} | {
stage: "started"
status: "started"
actionId: OpaqueId
actionKind: ActionKind
} | {
stage: "result"
status: ("completed" | "failed" | "cancelled" | "timed_out" | "truncated" | "unavailable" | "unknown")
actionId: OpaqueId
actionKind: ActionKind
} | {
stage: "check"
status: ("passed" | "failed" | "cancelled" | "timed_out" | "truncated" | "unavailable" | "not_started" | "unknown")
actionId: OpaqueId
actionKind: ("check" | "review")
} | {
stage: "terminal"
status: ("completed" | "failed" | "cancelled" | "timed_out" | "unknown")
actionId: null
actionKind: null
}))
export type OpaqueId = string
export type ActionKind = ("read" | "write" | "command" | "model" | "check" | "review" | "unknown")
