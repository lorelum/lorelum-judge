import { randomUUID } from "node:crypto";
import {
  type CodeSourceItem,
  codeSourceLines,
  type EvidenceRecovery,
  escapeEvidenceText,
  identityOf,
  type PendingObservation,
  projectCodeSource,
  projectVisibleCodeSource,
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
import type { EvaluationPorts } from "./types.js";

// No read selector means no new I/O. Only use a retained tail from an item
// the gap cites. Storage keys and their mapped source properties can use
// different casing. The unit mentioned alongside a key can locate its use.
function citedTail(
  gap: PendingObservation,
  source: SourceSnapshot,
  execution: ReviewExecutionV2,
  budget: number,
): { item: CodeSourceItem; read: NonNullable<PendingObservation["read"]> } | undefined {
  const projected = execution.attempts
    .find((attempt) => attempt.result)
    ?.evidenceBundle?.items.find(
      (row) => row.render?.state === "truncated" && gap.evidenceIds.includes(row.id),
    );
  const item = projected && source.items.find(({ id }) => id === projected.id);
  if (
    !item ||
    item.provenance !== "github" ||
    (item.role !== "target" && item.role !== "context") ||
    item.side === "current"
  )
    return;
  const terms = new Set<string>();
  const nouns = new Set<string>();
  const spelling = (word: string) => word.replaceAll("_", "").toLowerCase();
  const description = `${gap.question} ${gap.reason}`;
  for (const match of description.matchAll(/[`.'"]?([A-Za-z_$][\w$]*)/g)) {
    const word = match[1]!;
    if (match[0] !== word || /[_$]|[a-z][A-Z]/.test(word)) terms.add(spelling(word));
    else if (/^[A-Z][a-z]+$/.test(word)) nouns.add(word.toLowerCase());
  }
  if (!terms.size) return;
  const visible = projectVisibleCodeSource(item, projected.render, "escaped").completeLines;
  const lines = codeSourceLines(item.text);
  let best = 0,
    first = -1,
    last = -1;
  const hits = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    if (visible.has(item.startLine + i)) continue;
    const line = lines[i]!;
    if (/^\s*(?:\/\/|\/\*|\*|#\s|--)/.test(line)) continue;
    hits.clear();
    let namedUnit = false;
    for (const [word] of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
      const key = spelling(word);
      if (terms.has(key)) hits.add(key);
      if (nouns.has(key) || (key.endsWith("s") && nouns.has(key.slice(0, -1)))) namedUnit = true;
    }
    if (!hits.size) continue;
    // Prefer a concrete condition using the named values over a declaration
    // or import. A locator, not an inference that a comparison is incorrect.
    const comparison = /[!=]=|<>|\b(?:if|unless|when)\b/.test(line);
    const score = hits.size * 4 + Number(comparison) * 2 + Number(namedUnit);
    if (score > best) {
      best = score;
      first = last = i;
    } else if (score === best) last = i;
  }
  // Unrelated, equally plausible locations cannot be answered with one excerpt.
  if (first < 0 || last - first >= 24) return;
  const cost = (i: number) => escapeEvidenceText(`${item.startLine + i}:${lines[i]!}`).length + 1;
  let start = Math.max(0, first - 6, last - 23);
  let end = Math.min(lines.length - 1, last + 12, start + 23);
  let size = -1; // no trailing separator in projectCodeSource
  for (let i = start; i <= end; i++) size += cost(i);
  while (size > budget) {
    if (start === first && end === last) return;
    size -= first - start > end - last ? cost(start++) : cost(end--);
  }
  return {
    item,
    read: {
      path: item.path,
      side: item.side,
      startLine: item.startLine + start,
      endLine: item.startLine + end,
    },
  };
}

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
  const pin = source.comparisons[0];
  if (!pin || pin.kind !== "pull:merge-base" || source.comparisons.length !== 1) return;
  const attempt = execution.attempts.find((entry) => entry.result);
  const record = (gap: PendingObservation, detail: string) =>
    limitations.push(`补读记录：${gap.question} — ${detail}`);
  const budget = Math.min(plan.evidenceBudget ?? 180_000, 4096);
  let used = false;
  let recovery: EvidenceRecovery | undefined;
  for (const gap of pending) {
    if (gap.kind !== "evidence") continue;
    const retained =
      !gap.read && !used && readsLeft > 0 && !signal.aborted
        ? citedTail(gap, source, execution, budget)
        : undefined;
    const read = gap.read ?? retained?.read;
    if (!read) continue;
    const location = `${read.path}（${read.side === "old" ? "旧侧" : "新侧"} ${(read.side === "old" ? pin.mergeBase : pin.head)?.slice(0, 12)}，${read.startLine}–${read.endLine} 行）`;
    if (used) {
      record(gap, `${location}：本轮只补查一处，其余未核实。`);
      continue;
    }
    // Disallow paths that cannot be tree entries (including metadata URLs in discovered).
    if (
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Git paths containing control characters cannot be requested here.
      /[\\:\u0000-\u001f]/.test(read.path) ||
      !source.discovered.includes(read.path) ||
      read.path.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      record(gap, `${location}：不在获准的固定文件清单内，未读取。`);
      continue;
    }
    const version = read.side === "old" ? pin.mergeBase : pin.head;
    const matches = (item: CodeSourceItem) =>
      item.provenance === "github" &&
      item.path === read.path &&
      item.side === read.side &&
      item.version === version &&
      item.startLine <= read.startLine &&
      item.endLine >= read.startLine &&
      (item.complete || item.endLine >= read.endLine);
    const prior = source.items.filter(matches);
    const shown = prior.some((item) => {
      const projection = attempt?.evidenceBundle?.items.find(
        (entry) => entry.id === item.id,
      )?.render;
      if (!projection || projection.state === "withheld") return false;
      if (projection.state === "rendered" && !execution.shownLines?.[item.id]) return true;
      const visible = projectVisibleCodeSource(item, projection, "escaped").completeLines;
      for (let n = read.startLine; n <= Math.min(read.endLine, item.endLine); n++)
        if (
          !visible.has(n) ||
          (execution.shownLines?.[item.id] && !execution.shownLines[item.id]!.includes(n))
        )
          return false;
      return true;
    });
    if (shown) {
      record(gap, `${location}：原评价已展示所请求行；未重复读取，也未自动认定结论。`);
      continue;
    }
    if (!readsLeft || signal.aborted) {
      record(gap, `${location}：补读预算已用完或本轮已停止。`);
      continue;
    }
    // An inferred range is bound to the specific cited item, not a matching
    // path or side from another item. Only a validated explicit read permits I/O.
    let item = retained ? prior.find((entry) => entry === retained.item) : prior[0];
    if (!item && (!gap.read || !session)) {
      record(gap, `${location}：已保存材料未包含这里，不访问当前版本。`);
      continue;
    }
    used = true;
    if (!item && session) {
      const before = session.snapshot.issues.length;
      await session.read({ kind: "read", ...read });
      item = session.snapshot.items.find(
        (candidate) =>
          candidate.path === read.path &&
          candidate.side === read.side &&
          candidate.provenance === "github" &&
          candidate.version === version &&
          candidate.startLine === read.startLine &&
          candidate.endLine >= read.startLine &&
          candidate.endLine <= read.endLine,
      );
      if (!item) {
        const reason = session.snapshot.issues
          .slice(before)
          .map((issue) => issue.code)
          .join("、");
        record(gap, `${location}：未取得请求的材料${reason ? `（${reason}）` : ""}。`);
        continue;
      }
    }
    if (!item) continue;
    const endLine = Math.min(item.endLine, read.endLine);
    if (item.startLine !== read.startLine || item.endLine !== endLine) {
      const lines = codeSourceLines(item.text).slice(
        read.startLine - item.startLine,
        endLine - item.startLine + 1,
      );
      item = {
        ...item,
        id: `${item.id}:L${read.startLine}-${endLine}`,
        complete: false,
        startLine: read.startLine,
        endLine,
        text: lines.join("\n") + "\n",
      };
    }
    const identity = recoverySourceIdentity(plan.sourceIdentity, item);
    if (!identity.ok) throw new Error("invalid recovery source");
    recovery = {
      pendingId: gap.id,
      formalInputIdentity: execution.inputIdentity,
      planIdentity: execution.planIdentity,
      sourceIdentity: identity.identity,
      item,
    };
    const actual = `${item.path}@${item.version.slice(0, 12)}:${item.startLine}–${item.endLine}（${read.side === "old" ? "旧侧" : "新侧"}）`;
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
