// Generated from src/schemas by scripts/generate-protocol-types.ts. Do not edit.


export type TaskContract = (Metadata & {
/**
 * @minItems 1
 */
acceptance: [{
id: string
text: string
source: Source
}, ...({
id: string
text: string
source: Source
})[]]
})
export type Strings = string[]

export interface WorkflowPlan {
schema: "workflow-plan/v1"
id: string
revision: number
sources: import("./workflow-source.js").WorkflowSource[]
task: TaskContract
goal: string
scope: Strings
steps: WorkItem[]
checks: WorkItem[]
nonGoals: Strings
missing: Strings
conflicts: {
id: string
description: string
/**
 * @minItems 1
 */
sourceIds: [string, ...(string)[]]
}[]
}
export interface Metadata {
schema: "lorelum.judge.task-contract/v1"
id: string
taskClass: string
text: string
acceptance?: unknown
}
export interface Source {
origin: ("user" | "policy" | "contract" | "decision")
ref: string
}
export interface WorkItem {
id: string
description: string
acceptanceIds: Strings
}
