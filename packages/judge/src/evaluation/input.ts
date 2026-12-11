import {
  type CodeTarget,
  type SourceSnapshot,
  snapshot,
  validateCodeEvaluationReport,
  validateCodeTarget,
  validateSourceSnapshot,
} from "@lorelum/judge-protocol";
import { validateMethod } from "../review/method.js";
import { matchesSavedPullSource, SAVED_PULL_UNVERIFIED } from "../sources/saved-pull.js";
import { isRecord } from "../type-guards.js";
import type { EvaluateCodeInput, EvaluationPorts } from "./types.js";

export function normalizeTarget(target: CodeTarget | string): CodeTarget {
  if (typeof target === "string") {
    if (!target.trim()) throw new Error("target must not be empty");
    return /^https?:\/\//i.test(target)
      ? { kind: "github", url: target }
      : { kind: "local", path: target };
  }
  const checked = validateCodeTarget(target);
  if (!checked.ok) throw new Error("target must be a valid source selector");
  return checked.value;
}

function normalizeRequirements(
  input: EvaluateCodeInput,
): { id: string; text: string; source: string }[] {
  return (input.requirements ?? []).map((requirement, index) => {
    const text = typeof requirement === "string" ? requirement : requirement.text;
    const source = typeof requirement === "string" ? "user" : (requirement.source ?? "user");
    if (typeof text !== "string" || !text.trim() || typeof source !== "string" || !source.trim())
      throw new Error("requirements need text and a source");
    return { id: `explicit-${index + 1}`, text, source };
  });
}

export interface EvaluationInput {
  input: EvaluateCodeInput;
  ports: EvaluationPorts;
  target: CodeTarget;
  saved: SourceSnapshot | undefined;
  explicitRequirements: { id: string; text: string; source: string }[];
  rounds: number;
  reads: number;
  budget: number;
}

export function validateEvaluationInput(
  raw: EvaluateCodeInput,
  ports: EvaluationPorts,
): EvaluationInput {
  let saved: SourceSnapshot | undefined;
  if (!isRecord(raw)) throw new Error("input must be an object");
  const input = snapshot(raw) as unknown as EvaluateCodeInput;
  const target = normalizeTarget(input.target);
  if (input.request !== undefined && (typeof input.request !== "string" || !input.request.trim()))
    throw new Error("request must be non-empty text");
  if (
    input.id !== undefined &&
    (typeof input.id !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(input.id))
  )
    throw new Error("id must use letters, digits, dots, underscores, colons or hyphens");
  if (input.context !== undefined && !Array.isArray(input.context))
    throw new Error("context must be an array");
  if (input.requirementSources !== undefined && !Array.isArray(input.requirementSources))
    throw new Error("requirementSources must be an array");
  if (input.requirements !== undefined && !Array.isArray(input.requirements))
    throw new Error("requirements must be an array");
  if (
    input.opinions !== undefined &&
    (!Array.isArray(input.opinions) ||
      input.opinions.some(
        (opinion) =>
          !isRecord(opinion) ||
          typeof opinion.id !== "string" ||
          !/^[A-Za-z0-9_.:-]+$/.test(opinion.id) ||
          typeof opinion.text !== "string" ||
          !opinion.text.trim() ||
          (opinion.source !== undefined && typeof opinion.source !== "string"),
      ))
  )
    throw new Error("opinions need unique identifiers and text");
  if (
    new Set((input.opinions ?? []).map((opinion) => opinion.id)).size !==
    (input.opinions?.length ?? 0)
  )
    throw new Error("duplicate opinion id");
  if (input.previousReport !== undefined) {
    const previous = validateCodeEvaluationReport(input.previousReport);
    if (!previous.ok) throw new Error("previousReport is not a valid evaluation report");
  }
  if (ports.savedPullSource !== undefined) {
    const checked = validateSourceSnapshot(ports.savedPullSource);
    if (
      !checked.ok ||
      target.kind !== "github" ||
      !matchesSavedPullSource(checked.value, target.url)
    )
      throw new Error("saved source does not match a pinned public GitHub PR snapshot");
    if (
      input.context?.length ||
      input.requirementSources?.length ||
      input.previousReport !== undefined
    )
      throw new Error("saved PR evaluation cannot mix live selectors or a previous report");
    saved = checked.value;
    const comparison = saved.comparisons[0]!;
    saved.issues.push({
      code: SAVED_PULL_UNVERIFIED,
      message: `基于已保存版本 ${comparison.head}，GitHub 当前版本未核验`,
      source: comparison.source,
    });
  }
  const explicitRequirements = normalizeRequirements(input);
  if (ports.method?.kind !== "llm" || ports.model === undefined)
    throw new Error("an LLM model and explicit method configuration are required");
  const method = validateMethod(ports.method);
  if (!method.ok || method.value.kind !== "llm")
    throw new Error("invalid model method configuration");
  ports = { ...ports, method: method.value, limits: { ...ports.limits } };
  if (ports.signal !== undefined && !(ports.signal instanceof AbortSignal))
    throw new Error("invalid cancellation signal");
  if (
    ports.timeoutMs !== undefined &&
    (!Number.isSafeInteger(ports.timeoutMs) || ports.timeoutMs < 1)
  )
    throw new Error("timeout must be a positive integer");
  const rounds = ports.limits?.maxContextRounds ?? 2;
  const reads = ports.limits?.maxRequestsPerRound ?? 8;
  const budget = ports.limits?.evidenceBudget ?? 180_000;
  if (
    !Number.isSafeInteger(rounds) ||
    rounds < 0 ||
    rounds > 8 ||
    !Number.isSafeInteger(reads) ||
    reads < 1 ||
    reads > 64 ||
    !Number.isSafeInteger(budget) ||
    budget < 1 ||
    budget > 1_000_000
  )
    throw new Error("invalid evaluation limits");
  return { input, ports, target, saved, explicitRequirements, rounds, reads, budget };
}
