import { randomUUID } from "node:crypto";
import {
  CODE_REPORT_RENDERER_VERSION,
  type EvaluateCodeResult,
  type EvaluationPorts,
  type ExecuteReviewInput,
  executeCodeReview,
  finalizeCodeEvaluationReport,
  type PinnedCodeReview,
  renderCodeEvaluation,
} from "@lorelum/judge";
import {
  type CodeEvaluationReport,
  evidenceBundleIdentity,
  projectCodeSource,
  type ReviewPlan,
  type SourceSnapshot,
} from "@lorelum/judge-protocol";
import type { ModelGenerationConfig } from "@lorelum/judge-runtime";
import {
  DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION,
  describeEndpoint,
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  PROVIDER_ADAPTER_VERSION,
  PROVIDER_LABEL,
} from "@lorelum/provider-openai-compatible";
import { hasEvaluationMismatch, pinnedSourceLimitation } from "./review-validity.js";

export type ReviewMode = "fast" | "standard";

export function recordedReviewMode(report: CodeEvaluationReport): ReviewMode {
  const method = report.execution?.instrument.method;
  return method?.kind === "llm" &&
    method.provider.adapterVersion === DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION
    ? "fast"
    : "standard";
}

export function reviewMethod(
  selected: {
    endpoint: string;
    config: ModelGenerationConfig;
  },
  mode: ReviewMode = "standard",
): EvaluationPorts["method"] {
  const { model, ...decoding } = selected.config;
  return {
    kind: "llm",
    provider: {
      protocol: OPENAI_CHAT_COMPLETIONS_PROTOCOL,
      adapterVersion:
        mode === "fast" ? DEEPSEEK_THINKING_DISABLED_ADAPTER_VERSION : PROVIDER_ADAPTER_VERSION,
    },
    endpointIdentity: describeEndpoint(selected.endpoint).identity,
    model: { provider: PROVIDER_LABEL, name: model },
    ...(Object.keys(decoding).length ? { decoding } : {}),
  };
}

export interface FrozenFormalInput extends ExecuteReviewInput {
  plan: ReviewPlan;
  source: SourceSnapshot;
  followUpReferences?: readonly string[];
  pinned: PinnedCodeReview;
}

type Decoding = EvaluationPorts["method"]["decoding"];

function sameDecoding(a: Decoding, b: Decoding): boolean {
  return (
    a?.temperature === b?.temperature &&
    a?.topP === b?.topP &&
    a?.maxTokens === b?.maxTokens &&
    a?.seed === b?.seed
  );
}

// Only called with reports already accepted by the protocol validator. The retry takes
// its material order from the prior projection, which can differ from acquisition order.
export function frozenFormalInput(
  report: CodeEvaluationReport,
  method: EvaluationPorts["method"],
): FrozenFormalInput | undefined {
  const { plan, execution } = report;
  const attempt = execution?.attempts[0];
  const recorded = execution?.instrument.method;
  const request = attempt?.llm?.request;
  if (
    report.status !== "failed" ||
    report.result ||
    hasEvaluationMismatch(report) ||
    !plan ||
    plan.request !== report.request ||
    !execution ||
    execution.plannedCount !== 1 ||
    execution.shownLines !== undefined ||
    !report.source.consistent ||
    report.issues.some(
      (issue) => issue.code === "source_changed" || issue.code === "verification_unavailable",
    ) ||
    !report.source.items.some((item) => item.role === "target") ||
    !report.preparation.length ||
    report.preparation.some((entry) => entry.status !== "completed") ||
    attempt?.status !== "failed" ||
    attempt.failure?.category !== "provider" ||
    ![
      "network_error",
      "timeout",
      "http_error",
      "upstream_error",
      "invalid_response",
      "empty_response",
    ].includes(attempt.failure.code) ||
    attempt.rawResult !== undefined ||
    attempt.llm?.response !== undefined ||
    attempt.llm?.rawResponse !== undefined ||
    !attempt.evidenceBundle
  )
    return undefined;
  if (
    recorded?.kind !== "llm" ||
    recorded.model.version !== undefined ||
    recorded.provider.protocol !== method.provider.protocol ||
    recorded.provider.adapterVersion !== method.provider.adapterVersion ||
    recorded.endpointIdentity !== method.endpointIdentity ||
    recorded.model.name !== method.model.name ||
    recorded.model.provider !== method.model.provider ||
    !sameDecoding(recorded.decoding, method.decoding) ||
    !request?.renderIdentity ||
    request.messagesIdentity !== request.renderIdentity ||
    request.promptIdentity !== recorded.promptIdentity ||
    request.endpointIdentity !== method.endpointIdentity ||
    request.model !== method.model.name ||
    request.modelProvider !== method.model.provider ||
    !sameDecoding(request.parameters, method.decoding)
  )
    return undefined;

  const evidenceIdentity = evidenceBundleIdentity(attempt.evidenceBundle);
  if (!evidenceIdentity.ok) return undefined;
  const items = new Map(report.source.items.map((item) => [item.id, item]));
  const evidence = [];
  for (const entry of attempt.evidenceBundle.items) {
    const item = items.get(entry.id);
    if (!item || entry.status !== "present" || !entry.render) return undefined;
    evidence.push({ id: item.id, status: "present" as const, text: projectCodeSource(item) });
    items.delete(item.id);
  }
  if (items.size) return undefined;
  return {
    plan,
    source: report.source,
    definition: plan.definition,
    evidence,
    method,
    ...(execution.followUpReferences === undefined
      ? {}
      : { followUpReferences: execution.followUpReferences }),
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    pinned: {
      inputIdentity: execution.inputIdentity,
      instrumentIdentity: execution.instrumentIdentity,
      evidenceIdentity: evidenceIdentity.identity,
      renderIdentity: request.renderIdentity,
    },
  };
}

export async function retryFormalEvaluation(
  original: CodeEvaluationReport,
  frozen: FrozenFormalInput,
  ports: EvaluationPorts & { signal: AbortSignal },
): Promise<EvaluateCodeResult> {
  const next = await executeCodeReview({ ...frozen, signal: ports.signal }, ports);
  if (!next.ok) return next;
  const finalized = finalizeCodeEvaluationReport(
    {
      schema: original.schema,
      id: `evaluation-${randomUUID()}`,
      request: original.request,
      source: frozen.source,
      preparation: original.preparation,
      plan: frozen.plan,
      planIdentity: next.value.execution.planIdentity,
      execution: next.value.execution,
      ...(next.value.result === undefined ? {} : { result: next.value.result }),
      ...(original.previousReportIdentity === undefined
        ? {}
        : { previousReportIdentity: original.previousReportIdentity }),
      rendererVersion: CODE_REPORT_RENDERER_VERSION,
    },
    {
      // Keep acquisition/freshness observations. Missing follow-ups are derived anew.
      issues: original.issues.filter(({ code }) => code !== "missing_follow_up"),
      ...(ports.signal.aborted
        ? { stop: { kind: "cancelled", stage: "evaluation" } as const }
        : {}),
      limitations: [pinnedSourceLimitation],
    },
  );
  return finalized.ok
    ? { ok: true, value: finalized.value, text: renderCodeEvaluation(finalized.value) }
    : finalized;
}
