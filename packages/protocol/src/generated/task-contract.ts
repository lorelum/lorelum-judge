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
