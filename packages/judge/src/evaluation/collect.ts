import {
  type CodeSourceItem,
  type CodeSourceRole,
  type CodeTarget,
  codeEvaluationReportIdentity,
  codeSourceLines,
  identityOf,
  type SourceIssue,
  type SourceSnapshot,
} from "@lorelum/judge-protocol";
import { collectGithubSource } from "../sources/github.js";
import { collectCodeSources } from "../sources/index.js";
import { DEFAULT_SOURCE_LIMITS } from "../sources/shared.js";
import type { SourceSession } from "../sources/types.js";
import type { CodeEvaluationDraft } from "./finalize.js";
import { type EvaluationInput, normalizeTarget } from "./input.js";

export function emptyEvaluationSource(): SourceSnapshot {
  return {
    schema: "lorelum.judge.source-snapshot/v1",
    items: [],
    issues: [],
    discovered: [],
    omitted: [],
    comparisons: [],
    consistent: true,
  };
}

export function mergeSources(
  sessions: readonly SourceSession[],
  roles: readonly (CodeSourceRole | undefined)[],
): SourceSnapshot {
  const merged = emptyEvaluationSource();
  const ids = new Map<string, CodeSourceItem>();
  const priority: Record<CodeSourceRole, number> = {
    context: 0,
    opinion: 1,
    requirement: 2,
    target: 3,
  };
  for (const [index, session] of sessions.entries()) {
    const source = session.snapshot;
    merged.consistent &&= source.consistent;
    merged.issues.push(...source.issues);
    merged.discovered.push(...source.discovered);
    merged.omitted.push(...source.omitted);
    merged.comparisons.push(...source.comparisons);
    for (const item of source.items) {
      const role = item.role === "opinion" ? "opinion" : (roles[index] ?? item.role);
      const previous = ids.get(item.id);
      if (previous === undefined) {
        const copy = { ...item, role };
        ids.set(item.id, copy);
        merged.items.push(copy);
      } else if (
        previous.contentIdentity !== item.contentIdentity ||
        previous.text !== item.text ||
        previous.version !== item.version
      ) {
        merged.consistent = false;
        merged.issues.push({
          code: "source_identity_conflict",
          message: "The same source item identifier describes different material",
          source: item.path,
          fatal: true,
        });
      } else if (priority[role] > priority[previous.role]) previous.role = role;
    }
  }
  merged.discovered = [...new Set(merged.discovered)];
  merged.omitted = [...new Set(merged.omitted)];
  return merged;
}

function addReference(
  source: SourceSnapshot,
  id: string,
  text: string,
  role: "opinion" | "requirement",
  name: string,
): void {
  const content = identityOf("lorelum.judge.provided-reference/v1", text);
  if (!content.ok) throw new Error("invalid reference text");
  const lines = codeSourceLines(text).length;
  source.items.push({
    id,
    path: name,
    text,
    role,
    side: "current",
    version: content.identity,
    contentIdentity: content.identity,
    startLine: 1,
    endLine: lines,
    complete: true,
    provenance: "provided",
  });
}

export interface EvaluationReference {
  id: string;
  text: string;
  role: "requirement" | "opinion";
  name: string;
}

export interface EvaluationSources {
  selectors: readonly CodeTarget[];
  references: EvaluationReference[];
  requiredFollowUps: string[];
  itemLimit: number;
  refresh(): SourceSnapshot;
}

export async function acquireEvaluationSources(
  { input, target, saved, ports, rounds, reads, explicitRequirements }: EvaluationInput,
  sessions: SourceSession[],
  roles: (CodeSourceRole | undefined)[],
  report: CodeEvaluationDraft,
  signal: AbortSignal,
): Promise<EvaluationSources> {
  const selectors = [
    target,
    ...(input.context ?? []).map(normalizeTarget),
    ...(input.requirementSources ?? []).map(normalizeTarget),
  ];
  const contextEnd = 1 + (input.context?.length ?? 0);
  const sourceOptions = {
    ...ports.sources,
    ...(ports.sources?.roots === undefined ? {} : { roots: [...ports.sources.roots] }),
    ...(ports.sources?.github === undefined
      ? {}
      : {
          github: {
            ...ports.sources.github,
            ...(ports.sources.github.repositories === undefined
              ? {}
              : { repositories: [...ports.sources.github.repositories] }),
          },
        }),
    limits: { ...ports.sources?.limits },
    signal,
  };
  const maxRounds = saved ? 0 : rounds;
  for (const [index, selector] of selectors.entries()) {
    if (saved) break; // No live source session or verification for a historical snapshot.
    if (signal.aborted) throw new Error("cancelled");
    sessions.push(
      selector.kind === "github" && maxRounds > 0
        ? await collectGithubSource(selector, sourceOptions, reads * maxRounds)
        : await collectCodeSources(selector, sourceOptions),
    );
    roles.push(index === 0 ? undefined : index < contextEnd ? "context" : "requirement");
  }
  const references: EvaluationReference[] = [];
  for (const requirement of explicitRequirements)
    references.push({
      id: `explicit:${requirement.id}`,
      text: requirement.text,
      role: "requirement",
      name: requirement.source,
    });
  for (const opinion of input.opinions ?? [])
    references.push({
      id: `opinion:${opinion.id}`,
      text: opinion.text,
      role: "opinion",
      name: opinion.source ?? `用户意见 ${opinion.id}`,
    });
  const requiredFollowUps: string[] = (input.opinions ?? []).map(
    (opinion) => `opinion:${opinion.id}`,
  );
  if (input.previousReport !== undefined) {
    const previousIdentity = codeEvaluationReportIdentity(input.previousReport);
    if (!previousIdentity.ok) throw new Error("invalid previous report identity");
    report.previousReportIdentity = previousIdentity.identity;
    for (const problem of input.previousReport.result?.problems ?? []) {
      const reference = `${previousIdentity.identity}:${problem.id}`;
      requiredFollowUps.push(reference);
      references.push({
        id: `previous:${problem.id}`,
        text: JSON.stringify({
          reference,
          problem,
          originalSourceIdentity: input.previousReport.sourceIdentity,
        }),
        role: "opinion",
        name: `前次问题：${problem.title}`,
      });
    }
  }
  const refresh = () => {
    const source = saved ? { ...saved, items: [...saved.items] } : mergeSources(sessions, roles);
    for (const reference of references)
      addReference(source, reference.id, reference.text, reference.role, reference.name);
    report.source = source;
    return source;
  };
  return {
    selectors,
    references,
    requiredFollowUps,
    refresh,
    itemLimit: sourceOptions.limits.maxFiles ?? DEFAULT_SOURCE_LIMITS.maxFiles,
  };
}

export function authorizeEvaluationSources(
  source: SourceSnapshot,
  selectors: readonly CodeTarget[],
  allowModelDisclosure: boolean | undefined,
  diagnostics: SourceIssue[],
): void {
  if (!source.items.some((item) => item.role === "target"))
    throw new Error("no target material available");
  if (source.issues.some((issue) => issue.fatal)) throw new Error("source acquisition failed");
  // Even an empty comparison exposes inventory and can yield external context later.
  const external = selectors.some(
    (selector) =>
      selector.kind === "local" || selector.kind === "git" || selector.kind === "github",
  );
  if (external && allowModelDisclosure !== true) {
    diagnostics.push({
      code: "disclosure_not_authorized",
      message: "读取来源内容尚未获准发送给所配置模型；调用方须显式允许模型披露。",
      fatal: true,
    });
    throw new Error("source disclosure not authorized");
  }
}
