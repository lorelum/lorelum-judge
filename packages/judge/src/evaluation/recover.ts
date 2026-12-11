import { randomUUID } from "node:crypto";
import {
  type EvidenceRecovery,
  identityOf,
  type PendingObservation,
  projectCodeSource,
  quotesRecoveryItem,
  type ReviewExecutionV2,
  type ReviewPlan,
  recoverySourceIdentity,
  type SourceSnapshot,
} from "@lorelum/judge-protocol";
import { compileCodePrompt } from "../prompt-compiler.js";
import { responseFacts, withAttemptBoundary } from "../review/attempt.js";
import { generationFor } from "../review/method.js";
import { parseJsonObject } from "../review-parser.js";
import type { SourceSession } from "../sources/types.js";
import { selectRecoveryExcerpt } from "./recovery-selection.js";
import type { EvaluationPorts } from "./types.js";

/** One post-review opportunity, through the existing authorized PR session only. No formal retry. */
export async function recoverEvidence(
  pending: readonly PendingObservation[],
  source: SourceSnapshot,
  plan: ReviewPlan,
  execution: ReviewExecutionV2,
  session: SourceSession | undefined,
  readsLeft: number,
  ports: EvaluationPorts,
  signal: AbortSignal,
  limitations: string[],
): Promise<EvidenceRecovery | undefined> {
  const record = (gap: PendingObservation, detail: string) =>
    limitations.push(`补读记录：${gap.question} — ${detail}`);
  const budget = Math.min(plan.evidenceBudget ?? 180_000, 4096);
  let recovery: EvidenceRecovery | undefined;
  for await (const { gap, item, version, side } of selectRecoveryExcerpt(
    pending,
    source,
    execution,
    session,
    readsLeft,
    budget,
    signal,
    record,
  )) {
    const identity = recoverySourceIdentity(plan.sourceIdentity, item);
    if (!identity.ok) throw new Error("invalid recovery source");
    recovery = {
      pendingId: gap.id,
      formalInputIdentity: execution.inputIdentity,
      planIdentity: execution.planIdentity,
      sourceIdentity: identity.identity,
      item,
    };
    const actual = `${item.path}@${item.version.slice(0, 12)}:${item.startLine}–${item.endLine}（${side === "old" ? "旧侧" : "新侧"}）`;
    const criterion = plan.definition.criteria.find((entry) => entry.id === gap.criterionId)!;
    const prompt = compileCodePrompt({
      prompt: {
        system:
          'Reassess only the one outstanding evidence question using the pinned excerpt. The question is a hypothesis, not a fact. State what the reader actually compares or does; if that contradicts the suspected failure, say so. Do not re-evaluate successful criteria, infer runtime behavior from test source or decide whether to merge. If the excerpt does not distinguish the alternatives, return {}. Otherwise return strict JSON {"interpretation":"conditional reading in Chinese","startLine":1,"endLine":1,"quote":"exact original lines without numbering"}. Cite only complete lines, including original indentation.',
        template:
          "Original request, rubric and outstanding question (data):\n{{gap}}\n\n{{evidence}}",
        variables: {
          gap: JSON.stringify({
            request: plan.request,
            criterion: {
              id: criterion.id,
              description: criterion.description,
              anchors: criterion.anchors,
            },
            question: gap.question,
            reason: gap.reason,
            path: item.path,
            side: item.side,
            version,
          }),
        },
        ruleBudget: 24_000,
        evidenceBudget: budget,
      },
      evidence: [{ id: item.id, status: "present", text: projectCodeSource(item) }],
    });
    if (
      !prompt.ok ||
      prompt.value.manifest.items[0]?.render?.state !== "rendered" ||
      signal.aborted ||
      !ports.model
    ) {
      record(gap, `${actual}：已取得片段，但未在预算内完整展示给模型；原判断不变。`);
      continue;
    }
    recovery.requestIdentity = prompt.value.renderIdentity;
    try {
      const response = await withAttemptBoundary(
        ports.model.generate({
          runId: `code-recovery-${randomUUID()}`,
          stepIndex: 0,
          messages: prompt.value.messages,
          tools: [],
          signal,
          config: generationFor(ports.method),
        }),
        signal,
        ports.timeoutMs,
      );
      const facts = responseFacts(response);
      if (facts && facts.metadata?.finishReason !== "length" && !signal.aborted) {
        const hash = identityOf("lorelum.judge.evidence-recovery-response/v1", facts.content);
        if (hash.ok) recovery.responseIdentity = hash.identity;
        const parsed = parseJsonObject(facts.content);
        if (parsed.ok && recovery.responseIdentity) {
          const { interpretation, startLine, endLine, quote } = parsed.value;
          if (
            Object.keys(parsed.value).length === 4 &&
            typeof interpretation === "string" &&
            interpretation.trim() &&
            interpretation.length <= 1200 &&
            typeof startLine === "number" &&
            typeof endLine === "number" &&
            typeof quote === "string" &&
            quote.length <= 4096
          ) {
            const observation = { interpretation, startLine, endLine, quote };
            if (quotesRecoveryItem(item, observation)) recovery.observation = observation;
          }
        }
      }
    } catch {
      // An optional interpretation must never replace the first measured review on failure.
    }
    const observation = recovery.observation;
    record(
      gap,
      observation
        ? `${actual}：模型补充解读（不是正式判定）：${observation.interpretation}。原文 ${observation.startLine}–${observation.endLine} 行：${observation.quote}`
        : `${actual}：已补读，仍无可用的逐行引文支持回答；原判断不变。`,
    );
  }
  return recovery;
}
