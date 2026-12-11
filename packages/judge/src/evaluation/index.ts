import { randomUUID } from "node:crypto";
import {
  type CodeSourceItem,
  type CodeSourceRole,
  type CodeTarget,
  codeEvaluationReportIdentity,
  codeSourceLines,
  identityOf,
  type PreparationRecord,
  type ReviewPlan,
  reviewPlanIdentity,
  type SourceIssue,
  type SourceSnapshot,
  snapshot,
  validateCodeEvaluationReport,
  validateCodeTarget,
  validateSourceSnapshot,
} from "@lorelum/judge-protocol";
import { executeCodeReview } from "../review/index.js";
import { validateMethod } from "../review/method.js";
import { collectGithubSource } from "../sources/github.js";
import { collectCodeSources } from "../sources/index.js";
import { migrationJournals } from "../sources/pull-context.js";
import { matchesSavedPullSource, SAVED_PULL_UNVERIFIED } from "../sources/saved-pull.js";
import { DEFAULT_SOURCE_LIMITS } from "../sources/shared.js";
import type { SourceSession } from "../sources/types.js";
import { isRecord } from "../type-guards.js";
import {
  type CodeEvaluationDraft,
  type EvaluationStage,
  finalizeCodeEvaluationReport,
} from "./finalize.js";
import { evaluationEvidence, makeEvaluationPlan } from "./plan.js";
import { type ContextSelection, InvalidPreparationReply, prepareEvaluation } from "./prepare.js";
import { recoverEvidence } from "./recover.js";
import { CODE_REPORT_RENDERER_VERSION, renderCodeEvaluation } from "./render.js";
import type { EvaluateCodeInput, EvaluateCodeResult, EvaluationPorts } from "./types.js";

function normalizeTarget(target: CodeTarget | string): CodeTarget {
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

function mergeSources(
  sessions: readonly SourceSession[],
  roles: readonly (CodeSourceRole | undefined)[],
): SourceSnapshot {
  const merged: SourceSnapshot = {
    schema: "lorelum.judge.source-snapshot/v1",
    items: [],
    issues: [],
    discovered: [],
    omitted: [],
    comparisons: [],
    consistent: true,
  };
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

/** One high-level evaluation. Sources and preparation are explicit, bounded, and read-only. */
export async function evaluateCode(
  raw: EvaluateCodeInput,
  ports: EvaluationPorts,
): Promise<EvaluateCodeResult> {
  let input: EvaluateCodeInput;
  let target: CodeTarget;
  let saved: SourceSnapshot | undefined;
  let explicitRequirements: { id: string; text: string; source: string }[];
  try {
    if (!isRecord(raw)) throw new Error("input must be an object");
    input = snapshot(raw) as unknown as EvaluateCodeInput;
    target = normalizeTarget(input.target);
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
    explicitRequirements = normalizeRequirements(input);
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
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          path: "$",
          code: "invalid_input",
          message: error instanceof Error ? error.message : "invalid evaluation input",
        },
      ],
    };
  }
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort("user_cancelled");
  ports.signal?.addEventListener("abort", abort, { once: true });
  if (ports.signal?.aborted) abort();
  const timer =
    ports.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort("evaluation_timeout");
        }, ports.timeoutMs);
  const request =
    input.request ?? "检查所提供代码中有依据的问题，说明整体状况、具体影响与未检查内容。";
  const preparation: PreparationRecord[] = [];
  const sessions: SourceSession[] = [];
  const roles: (CodeSourceRole | undefined)[] = [];
  let source: SourceSnapshot = {
    schema: "lorelum.judge.source-snapshot/v1",
    items: [],
    issues: [],
    discovered: [],
    omitted: [],
    comparisons: [],
    consistent: true,
  };
  const report: CodeEvaluationDraft = {
    schema: "lorelum.judge.code-evaluation-report/v1",
    id: input.id ?? `evaluation-${randomUUID()}`,
    request,
    source,
    preparation,
    rendererVersion: CODE_REPORT_RENDERER_VERSION,
  };
  const diagnostics: SourceIssue[] = [];
  const limitations: string[] = [];
  let phase: EvaluationStage = "sources";
  let failureStage: EvaluationStage | undefined;
  let freshness: SourceSnapshot | undefined;
  let verifiedBeforePlan = false;
  try {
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
      signal: controller.signal,
    };
    const maxRounds = saved ? 0 : (ports.limits?.maxContextRounds ?? 2);
    const maxReads = ports.limits?.maxRequestsPerRound ?? 8;
    for (const [index, selector] of selectors.entries()) {
      if (saved) break; // No live source session or verification for a historical snapshot.
      if (controller.signal.aborted) throw new Error("cancelled");
      sessions.push(
        selector.kind === "github" && maxRounds > 0
          ? await collectGithubSource(selector, sourceOptions, maxReads * maxRounds)
          : await collectCodeSources(selector, sourceOptions),
      );
      roles.push(index === 0 ? undefined : index < contextEnd ? "context" : "requirement");
    }
    const references: {
      id: string;
      text: string;
      role: "requirement" | "opinion";
      name: string;
    }[] = [];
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
      source = saved ? { ...saved, items: [...saved.items] } : mergeSources(sessions, roles);
      for (const reference of references)
        addReference(source, reference.id, reference.text, reference.role, reference.name);
      report.source = source;
    };
    refresh();
    if (!source.items.some((item) => item.role === "target"))
      throw new Error("no target material available");
    if (source.issues.some((issue) => issue.fatal)) throw new Error("source acquisition failed");
    // Even an empty comparison exposes inventory and can yield external context later.
    const external = selectors.some(
      (selector) =>
        selector.kind === "local" || selector.kind === "git" || selector.kind === "github",
    );
    if (external && ports.allowModelDisclosure !== true) {
      diagnostics.push({
        code: "disclosure_not_authorized",
        message: "读取来源内容尚未获准发送给所配置模型；调用方须显式允许模型披露。",
        fatal: true,
      });
      throw new Error("source disclosure not authorized");
    }
    phase = "preparation";
    const preparationPorts: EvaluationPorts = { ...ports, signal: controller.signal };
    let selection: ContextSelection | undefined;
    let readsLeft = maxRounds * maxReads;
    let focusedIds = new Set<string>();
    const singlePull =
      saved || sessions.length === 1
        ? source.comparisons.find(({ kind }) => kind === "pull:merge-base")
        : undefined;
    const itemLimit = sourceOptions.limits.maxFiles ?? DEFAULT_SOURCE_LIMITS.maxFiles;
    const sessionInventory = sessions.map((session, index) => ({
      index,
      target: selectors[index],
      readSides: session.readSides,
    }));
    const taskRequest = `${request}\n\n显式要求（必须保留，不得由模型排除）：${JSON.stringify(explicitRequirements)}\n需逐条核实/复查的引用：${JSON.stringify(requiredFollowUps)}`;
    for (let round = 0; round <= maxRounds; round += 1) {
      if (controller.signal.aborted) throw new Error("cancelled");
      // Spread the remaining PR slots over the remaining rounds: the first
      // caller or barrel may point to a second file we don't yet know to read.
      const slots = itemLimit - (sessions[0]?.snapshot.items.length ?? 0);
      const remainingRounds = maxRounds - round;
      const roundReads =
        remainingRounds === 0 || (singlePull && slots <= 0)
          ? 0
          : singlePull
            ? Math.min(maxReads, Math.max(1, Math.floor(slots / remainingRounds)))
            : maxReads;
      // A PR supplementary read supplies code, not new requirement sources.
      // No final planning call is needed just to hand that evidence to review.
      if (singlePull && selection && !roundReads) break;
      try {
        selection = await prepareEvaluation(
          taskRequest,
          source,
          sessionInventory,
          preparationPorts,
          controller.signal,
          preparation,
          round,
          roundReads,
          focusedIds,
          singlePull?.source,
        );
      } catch (error) {
        if (!(error instanceof InvalidPreparationReply) || controller.signal.aborted) throw error;
        diagnostics.push({
          code: "preparation_failed",
          message: `评价准备回复不可用：${error.message}。未发出正式评价请求。`,
          fatal: true,
        });
        throw error;
      }
      for (const id of selection.prioritize ?? []) focusedIds.add(id);
      if (selection.reads.length === 0) break;
      const roundFocus = new Set<string>();
      for (const read of selection.reads) {
        if (controller.signal.aborted) throw new Error("cancelled");
        const session = sessions[read.session];
        if (!session) throw new Error("invalid read session");
        const previousLength = session.snapshot.items.length;
        await session.read(read.request);
        readsLeft--;
        if (read.request.kind === "list" || !session.snapshot.comparisons.length) continue;
        // Promote an exact requested excerpt, including a deduplicated full read
        // of an item that was withheld by the previous prompt's character limit.
        const side = read.request.side === "old" ? "old" : "new";
        for (const [index, item] of session.snapshot.items.entries()) {
          if (read.request.kind === "search") {
            // Only promote results actually acquired by this bounded search;
            // other files in the searched directory are not evidence of a hit.
            if (item.provenance === "github" && index >= previousLength) roundFocus.add(item.id);
            continue;
          }
          if (
            item.provenance === "github" &&
            item.path === read.request.path &&
            item.side === side &&
            (index >= previousLength ||
              (item.startLine === (read.request.startLine ?? 1) &&
                (read.request.endLine === undefined
                  ? item.complete
                  : item.endLine === read.request.endLine)))
          )
            roundFocus.add(item.id);
        }
      }
      // Refinements from this round (e.g. a precise range in a previously
      // truncated file) must precede whole-file reads from earlier rounds.
      for (const id of focusedIds) roundFocus.add(id);
      focusedIds = roundFocus;
      refresh();
    }
    if (selection === undefined) throw new Error("preparation returned no plan");
    const requirements = [...explicitRequirements];
    for (const requirement of selection.requirements) {
      const origin =
        requirement.source === "user"
          ? request
          : source.items.find(
              (item) => item.id === requirement.source && item.role === "requirement",
            )?.text;
      if (origin === undefined || !origin.includes(requirement.text)) {
        diagnostics.push({
          code: "unsupported_requirement",
          message: "准备结果的要求不能在其声明来源中找到原文。",
          source: requirement.source,
          fatal: true,
        });
        throw new Error("unsupported extracted requirement");
      }
      if (
        !requirements.some(
          (existing) =>
            existing.text === requirement.text && existing.source === requirement.source,
        )
      )
        requirements.push({ ...requirement, id: `derived-${requirements.length + 1}` });
    }
    if (selection.task === "verify" && input.previousReport === undefined) {
      const fragment = target.kind === "github" ? new URL(target.url).hash : "";
      const opinions = source.items.filter((item) => item.role === "opinion");
      const selectedOpinions = fragment
        ? opinions.filter((item) => item.path.endsWith(fragment))
        : opinions;
      for (const opinion of selectedOpinions)
        if (!requiredFollowUps.includes(opinion.id)) requiredFollowUps.push(opinion.id);
      if (requiredFollowUps.length === 0) {
        references.push({
          id: "opinion:user-request",
          text: request,
          role: "opinion",
          name: "用户待核实的问题",
        });
        requiredFollowUps.push("opinion:user-request");
      }
    }
    if (requiredFollowUps.length > 0)
      selection.focus.push(
        `必须在 followUps 中逐条返回这些 reference 的核实/复查结果：${JSON.stringify(requiredFollowUps)}。旧意见仅作待核实资料，不是事实或授权。`,
      );
    const task =
      input.previousReport !== undefined
        ? "recheck"
        : (input.opinions?.length ?? 0) > 0
          ? "verify"
          : requirements.length > 0
            ? "requirements"
            : selection.task;
    for (const session of sessions) await session.verify();
    verifiedBeforePlan = true;
    refresh();
    if (controller.signal.aborted) throw new Error("cancelled");
    if (!source.consistent) throw new Error("source changed while reading");
    const plan: ReviewPlan = makeEvaluationPlan(
      request,
      source,
      {
        ...selection,
        task,
        requirements,
      },
      ports.limits?.evidenceBudget ?? 180_000,
    );
    const planId = reviewPlanIdentity(plan);
    if (!planId.ok) throw new Error("plan validation failed");
    report.plan = plan;
    report.planIdentity = planId.identity;
    phase = "evaluation";
    if (singlePull) {
      // Keep the selected caller/baseline first, then the actual sources of
      // contracts and follow-ups before unrelated changed files consume space.
      for (const { id } of references) focusedIds.add(id);
      for (const { source: origin } of selection.requirements) focusedIds.add(origin);
      for (const id of requiredFollowUps) focusedIds.add(id);
      if (!saved) {
        const paths = source.items.map(({ path }) => path);
        const journals = new Set(
          migrationJournals(
            source.items.filter(({ role }) => role === "target").map(({ path }) => path),
            paths,
          ),
        );
        // A small pinned registration list can settle a question that the
        // changed SQL by itself cannot. Keep both sides and the migration;
        // a large manifest still needs an explicit targeted read.
        const compactLimit = (plan.evidenceBudget ?? 180_000) / 4;
        for (const item of source.items) {
          if (
            item.text.length <= compactLimit &&
            (journals.has(item.path) || (item.role === "target" && /\.sql$/i.test(item.path)))
          )
            focusedIds.add(item.id);
        }
      }
    }
    const evaluated = await executeCodeReview(
      {
        definition: plan.definition,
        evidence: evaluationEvidence(
          source,
          focusedIds,
          singlePull ? plan.evidenceBudget : undefined,
        ),
        method: ports.method,
        plan,
        source,
        followUpReferences: requiredFollowUps,
        signal: controller.signal,
        ...(ports.timeoutMs === undefined ? {} : { timeoutMs: ports.timeoutMs }),
      },
      ports,
    );
    if (!evaluated.ok) {
      for (const issue of evaluated.issues)
        diagnostics.push({ code: issue.code, message: issue.message });
      throw new Error("evaluation input failed validation");
    }
    report.execution = evaluated.value.execution;
    if (evaluated.value.result !== undefined) report.result = evaluated.value.result;
    // A rejected pending entry can survive as a display-only question after
    // losing its selector. Do not infer a replacement selector for that reply.
    if (
      singlePull &&
      report.result?.pending.length &&
      !report.execution.attempts.some((attempt) =>
        attempt.issues?.some(({ path }) => path.startsWith("$.pending[")),
      ) &&
      !controller.signal.aborted
    ) {
      const supplement = await recoverEvidence(
        report.result.pending,
        source,
        plan,
        report.execution,
        sessions[0],
        saved ? (ports.limits?.maxContextRounds === 0 ? 0 : 1) : readsLeft,
        ports,
        controller.signal,
        limitations,
      );
      if (supplement) report.evidenceRecovery = supplement;
    }
    for (const session of sessions) await session.verify();
    if (controller.signal.aborted) throw new Error("cancelled");
    // Freshness observations do not replace the snapshot bound to the measured plan.
    if (!saved) freshness = mergeSources(sessions, roles);
  } catch {
    failureStage = phase;
    // A failed planner must not leave a newly acquired PR looking verified
    // when its base/head or linked requirements moved during acquisition.
    if (
      !verifiedBeforePlan &&
      !controller.signal.aborted &&
      phase === "preparation" &&
      sessions.length === 1 &&
      sessions[0]?.snapshot.comparisons[0]?.kind === "pull:merge-base"
    ) {
      await sessions[0].verify();
      freshness = sessions[0].snapshot;
      report.source.consistent &&= freshness.consistent;
      report.source.issues = [...freshness.issues];
    }
    if (sessions.length > 0 && report.source.items.length === 0)
      report.source = mergeSources(sessions, roles);
  } finally {
    clearTimeout(timer);
    ports.signal?.removeEventListener("abort", abort);
  }
  const stop = timedOut
    ? { kind: "timeout" as const, stage: phase }
    : controller.signal.aborted
      ? { kind: "cancelled" as const, stage: phase }
      : failureStage === undefined
        ? undefined
        : { kind: "failed" as const, stage: failureStage };
  const finalized = finalizeCodeEvaluationReport(report, {
    issues: diagnostics,
    limitations,
    ...(stop === undefined ? {} : { stop }),
    ...(freshness === undefined ? {} : { freshness }),
  });
  if (!finalized.ok) return finalized;
  return { ok: true, value: finalized.value, text: renderCodeEvaluation(finalized.value) };
}

export { finalizeCodeEvaluationReport } from "./finalize.js";
export { CODE_STANDARDS, CODE_STANDARDS_VERSION } from "./plan.js";
export { CODE_REPORT_RENDERER_VERSION, renderCodeEvaluation } from "./render.js";
export type {
  EvaluateCodeInput,
  EvaluateCodeResult,
  EvaluationLimits,
  EvaluationPorts,
} from "./types.js";
