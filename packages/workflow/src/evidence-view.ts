import type { EvidenceMaterial } from "@lorelum/judge";
import {
  validateWorkflowCheckResult,
  validateWorkflowCheckSpec,
  type WorkflowEvidence,
} from "@lorelum/judge-protocol";

/** File read by the host from the frozen candidate under disclosure authorization. */
export interface WorkflowCandidateFile {
  readonly path: string;
  readonly identity: string;
  readonly content: string;
}

type RecordedCheck = WorkflowEvidence["checks"][number];
interface EvidenceReference {
  readonly evidenceId: string;
  readonly candidateIdentity: string;
}

export interface WorkflowEvidenceView {
  candidate(path: string): (WorkflowCandidateFile & EvidenceReference) | undefined;
  check(id: string): (RecordedCheck & EvidenceReference) | undefined;
}

// Judge evidence IDs have a restricted alphabet. Encode the lookup key without depending on order.
export function workflowCandidateEvidenceId(path: string): string {
  return `candidate:${Buffer.from(path).toString("base64url")}`;
}

export function workflowCheckEvidenceId(id: string): string {
  return `check:${Buffer.from(id).toString("base64url")}`;
}

// Preserve exact file bytes after the judge normalizes evidence text to NFC.
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
function present(id: string, value: object): EvidenceMaterial {
  const json = JSON.stringify(value);
  if (json === json.normalize("NFC")) return { id, status: "present", text: json };
  const parts: string[] = [];
  let offset = 0;
  for (const { segment, index } of graphemes.segment(json)) {
    if (segment === segment.normalize("NFC")) continue;
    parts.push(
      json.slice(offset, index),
      segment.replace(
        /[\u0080-\uffff]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    );
    offset = index + segment.length;
  }
  parts.push(json.slice(offset));
  return { id, status: "present", text: parts.join("") };
}

export function candidateMaterial(
  candidateIdentity: string,
  { path, identity, content }: WorkflowCandidateFile,
): EvidenceMaterial {
  if (typeof path !== "string" || typeof identity !== "string" || typeof content !== "string") {
    throw new Error("Invalid frozen candidate evidence");
  }
  return present(workflowCandidateEvidenceId(path), { candidateIdentity, path, identity, content });
}

export function checkMaterial(
  candidateIdentity: string,
  { spec, result }: RecordedCheck,
): EvidenceMaterial {
  const id = workflowCheckEvidenceId(spec.id);
  return result.status === "passed" || result.status === "failed"
    ? present(id, { candidateIdentity, spec, result })
    : { id, status: "unavailable" };
}

/** Read only the materials that the judge supplied to this checker invocation. */
export function workflowEvidenceView(evidence: readonly EvidenceMaterial[]): WorkflowEvidenceView {
  function envelope(id: string): Record<string, unknown> | undefined {
    const material = evidence.find((entry) => entry.id === id);
    if (material?.status !== "present" || typeof material.text !== "string") return undefined;
    try {
      const value: unknown = JSON.parse(material.text);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Malformed material cannot support a verdict.
    }
    return undefined;
  }
  return {
    candidate(path) {
      const evidenceId = workflowCandidateEvidenceId(path);
      const file = envelope(evidenceId);
      if (
        file?.path !== path ||
        typeof file.candidateIdentity !== "string" ||
        typeof file.identity !== "string" ||
        typeof file.content !== "string"
      )
        return undefined;
      return {
        evidenceId,
        candidateIdentity: file.candidateIdentity,
        path,
        identity: file.identity,
        content: file.content,
      };
    },
    check(id) {
      const evidenceId = workflowCheckEvidenceId(id);
      const check = envelope(evidenceId);
      if (typeof check?.candidateIdentity !== "string") return undefined;
      const spec = validateWorkflowCheckSpec(check.spec);
      const result = validateWorkflowCheckResult(check.result);
      if (
        !spec.ok ||
        spec.value.id !== id ||
        !result.ok ||
        (result.value.status !== "passed" && result.value.status !== "failed")
      )
        return undefined;
      return {
        evidenceId,
        candidateIdentity: check.candidateIdentity,
        spec: spec.value,
        result: result.value,
      };
    },
  };
}
