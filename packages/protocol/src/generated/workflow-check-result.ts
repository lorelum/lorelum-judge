// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


export interface WorkflowCheckResult {
status: ("passed" | "failed" | "cancelled" | "timed_out" | "truncated" | "unavailable" | "not_started")
exitCode: (number | null)
stdout: string
stderr: string
}
