// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


export type Executable = string
export type Args = string[]
export type Count = number
export type Paths = ("." | string)[]

export interface WorkflowCheckSpec {
id: string
executable: Executable
args: Args
cwd: ("." | string)
version: (string | null)
environmentIdentity: (string | null)
timeoutMs: Count
maxOutputBytes: Count
readPaths: Paths
}
