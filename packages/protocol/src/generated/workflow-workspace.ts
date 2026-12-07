// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


/**
 * Normalized relative POSIX path with no empty, dot or parent components.
 */
export type EntryPath = string

export interface WorkflowWorkspace {
schema: "workflow-workspace/v1"
sourceIdentity: string
gitIdentity: string
rootIdentity: {
dev: string
ino: string
}
directories: {
path: EntryPath
mode: number
}[]
files: {
path: EntryPath
source: ("committed" | "modified" | "untracked" | "unknown")
excluded: boolean
exclusionReason: (string | null)
status: ("present" | "deleted" | "unknown")
contentIdentity: (string | null)
mode: (number | null)
}[]
}
