import type { ReviewObservation } from "./review-validity.js";
import { invalidEvaluationMessage } from "./review-validity.js";

type Kind = NonNullable<ReviewObservation["kind"]>;
type Section = Kind | "author" | "materials" | "checked" | "existing";
const sections = {
  finding: "已定位的问题（限于所列条件和材料）",
  question: "审查方还需核实",
  conditional: "条件或依据仍待核实",
  concern: "需要关注",
  minor: "影响较小的发现",
  existing: "建议修改（与本次改动的关系见归因）",
  author: "需要作者决定",
  note: "其他局部观察",
} as const;

// Drop a whole dependent sentence, not just the reference: stripping “见待核项”
// could turn an unsupported inference into an apparently independent assertion.
const bookkeeping =
  /(?:另行|单独|另)(?:列为|列入|列作|列在|计入).{0,12}(?:待核|问题项|维度)|(?:behavior|boundaries|security|concurrency|performance|maintenance)\s*(?:项|维度)|不重复计为|(?:见|参见)(?:上述|下述|对应|其他|另一|第\s*\d+\s*个?)?(?:待核项|待核实项|问题项|发现项)|\$\.(?:problems|pending|summary|verdicts|followUps)\[|\b(?:see|listed (?:under|as)) (?:the )?(?:pending item|finding|verdict)\b/i;
const sentences = (text: string) => text.split(/(?<=[。！？\n])|(?<=[.!?])(?=\s)/);
export function independentText(
  text: string,
  rejected: ReadonlySet<string>,
  whole = false,
): string {
  const parts = sentences(text);
  const independent = parts.filter((sentence) => {
    if (bookkeeping.test(sentence)) return false;
    const lower = sentence.toLowerCase();
    for (const id of rejected) {
      for (let i = lower.indexOf(id); i >= 0; i = lower.indexOf(id, i + id.length))
        if (!/[\w-]/.test(lower[i - 1] ?? "") && !/[\w-]/.test(lower[i + id.length] ?? ""))
          return false;
    }
    return true;
  });
  if (whole && independent.length !== parts.length) return "";
  return independent.join("").trim();
}

const uncertainty =
  /[?？]|是否|能否|无法(?:判定|确定|确认|判断|对.{1,30}下结论)|取决于|尚未(?:核实|确认)|未读到|已读范围之外|\b(?:whether|unclear|unknown|not (?:shown|verified))\b/i;
const contrast = /[；;，,。]\s*(?:但(?:是)?|然而|不过|but\b|however\b)[，,]?\s*/i;
const limitation =
  /(?:^|[。！？.!?；;]\s*)(?:(?:有限)?不足|局限(?:性)?|limitations?|caveats?)\s*[:：]\s*/i;
const clean =
  /未(?:发现|见到|显示)(?:具体|实际)?(?:.{0,16})(?:缺陷|风险|影响|问题|越权|交错)|没有确认.{0,16}问题|都有明确(?:错误响应|退出码)|\bno (?:evidence of|known|concrete|observed) (?:issues?|defects?|regressions?|risks?)\b/i;
const qualification =
  /可能|建议|应当|应改|需要改|仍有|仍会|仍需|隐患|\b(?:might|may|should|risk|recommend|instead)\b/i;
const authorPrefix =
  /^(?:需要作者决定|需要作者确认|作者决定|作者需确认|required author decision|author decision)\s*[:：]\s*/i;
const materialPrefix = /^未覆盖[:：]\s*/;
function primary(entry: ReviewObservation) {
  if (entry.origin) return entry.origin === "problem" || entry.origin === "pending";
  return (
    entry.kind === "finding" ||
    entry.kind === "minor" ||
    (entry.kind === "question" && (entry.text.includes("\n") || authorPrefix.test(entry.text)))
  );
}

// Match a limitation to its authoritative record, never two structured
// questions to each other. A pending item need not cite any evidence.
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const incidental =
  /^(?:是否|能否|如果|可能|需要|无法|确认|核实|取决|没有|发现|问题|材料|代码|审查|所示|已读|未读|尚未|一个|the|this|that|with|from|whether|when|could|would|should|does|not|for|and|are|has|may|have|been)$/i;
function vocabulary(text: string) {
  const words = new Set<string>();
  let previous = "";
  for (const { segment, isWordLike } of segmenter.segment(text.toLowerCase())) {
    // ICU sometimes segments the same Chinese technical term as two
    // one-character words (e.g. 校|验). Keep that adjacent pair as well.
    const single = isWordLike && segment.length === 1 && /\p{Script=Han}/u.test(segment);
    const word = single ? previous + segment : segment;
    if (isWordLike && word.length > 1 && !incidental.test(word)) words.add(word);
    previous = single ? segment : "";
  }
  return words;
}

// A question about another operation in the same file does not qualify an
// assessed finding. Match the recorded premise, not just its source or rubric.
export function questionsPremise(premise: string, question: string) {
  const terms = vocabulary(premise);
  let matches = 0;
  for (const term of vocabulary(question)) if (terms.has(term) && ++matches >= 2) return true;
  return false;
}

interface Topic {
  text: string;
  lines: Set<string>;
  words: Set<string>;
  question: boolean;
}
function repeated(text: string, question: boolean, owners: Topic[]) {
  let words: Set<string> | undefined;
  let focus: Set<string> | undefined;
  for (const owner of owners) {
    if (owner.text === text || owner.lines.has(text)) return true;
    // A new explicit question can share an entire setup (file, operation,
    // caller) with a pending item but ask about a different consequence.
    // Only trade indirect commentary for its authoritative question.
    if (/[?？]/.test(text) || owner.question !== question) continue;
    words ??= vocabulary(text);
    let common = 0;
    for (const word of words) if (owner.words.has(word)) common++;
    if (common < 4 || common < words.size * (question ? 1 / 3 : 2 / 3)) continue;
    if (question) {
      // A long shared setup isn't the question. Check the operative clause
      // too, so e.g. a question about locking isn't lost to one about rebuilds.
      focus ??= vocabulary(text.split(/[,，]/).findLast((part) => uncertainty.test(part)) ?? text);
      for (const term of focus) if (owner.words.has(term)) return true;
    } else return true;
  }
  return false;
}
function topic(entry: ReviewObservation) {
  return {
    text: entry.text,
    lines: new Set(sentences(entry.text).map((s) => s.trim())),
    words: vocabulary(entry.text),
    question: entry.kind === "question",
  };
}

// Verdicts and unlinked summaries can mix checked facts with several
// independent limitations. Resolve ownership per clause, not per paragraph:
// suppressing one echo must never consume its sibling or lend it a citation.
function commentary(entry: ReviewObservation): ReviewObservation[] {
  if (primary(entry) || !entry.kind || entry.origin === "followUp" || entry.kind === "conditional")
    return [entry];
  const clauses: ReviewObservation[] = [];
  const parts = entry.text.split(limitation);
  for (const [i, part] of parts.entries()) {
    const spans = part.split(contrast);
    for (const [j, span] of spans.entries()) {
      const pieces = sentences(span).flatMap((s) => s.split(/(?<=[；;])/));
      for (const raw of pieces) {
        const text = raw.trim();
        if (!text) continue;
        let kind = entry.kind;
        if (uncertainty.test(text)) kind = "question";
        else if (i || j || qualification.test(text)) kind = "concern";
        else if (kind !== "concern" && (j < spans.length - 1 || i < parts.length - 1)) continue;
        else if (clean.test(text)) kind = "note";
        clauses.push({ ...entry, kind, text });
      }
    }
  }
  return clauses;
}

function citedPlaces(citations: ReviewObservation["citations"]) {
  const ids = new Map<string, Set<string>>();
  for (const { location, evidenceId } of citations) {
    if (!location || !evidenceId) continue;
    const group = ids.get(location);
    if (group) group.add(evidenceId);
    else ids.set(location, new Set([evidenceId]));
  }
  // Prefer comparable line ranges over an unanchored file on the other side.
  const anchored = (s: string) => /:\d+/.test(s);
  const locations = [...ids.keys()].sort((a, b) => Number(anchored(b)) - Number(anchored(a)));
  const first = locations[0];
  if (!first) return "";
  const otherSide = first.includes("（修改后）")
    ? "（修改前）"
    : first.includes("（修改前）")
      ? "（修改后）"
      : undefined;
  const next = locations[1];
  const second =
    next &&
    ((otherSide &&
      locations.find((s) => s.includes(otherSide) && anchored(s) === anchored(next))) ||
      next);
  return [first, second]
    .flatMap((location) => {
      if (!location) return [];
      const group = ids.get(location)!;
      return group.size === 1 ? location : `${location} [${group.values().next().value}]`;
    })
    .join("；");
}

export function observationBrief(entries: ReviewObservation[], scope?: string): string {
  const owners = entries.filter(primary).map(topic);
  const groups = new Map<Section, Set<string>>();
  const add = (section: Section, text: string) => {
    const group = groups.get(section);
    if (group) group.add(text);
    else groups.set(section, new Set([text]));
  };
  const seen = new Set<string>();
  const checked = new Set<string>();
  // If an adverse verdict and a summary use the very same words, keep the
  // adverse verdict's classification and evidence, regardless of input order.
  const priority = (entry: ReviewObservation) =>
    primary(entry) ? 0 : entry.kind === "concern" || entry.kind === "conditional" ? 1 : 2;
  for (const entry of entries.flatMap(commentary).sort((a, b) => priority(a) - priority(b))) {
    let text = entry.text;
    let section: Section = entry.kind ?? (text.startsWith("尚待核实：") ? "question" : "note");
    const authoritative = primary(entry);
    if (entry.origin === "problem" && section === "note") {
      section = "existing";
    } else if (section === "question" && authorPrefix.test(text)) {
      text = text.replace(authorPrefix, "");
      section = "author";
    } else if (section === "question" && materialPrefix.test(text)) {
      text = text.replace(materialPrefix, "");
      section = "materials";
    } else if (
      !authoritative &&
      (section === "question" || section === "note") &&
      entry.origin !== "followUp"
    ) {
      // Plain favorable verdict clauses are coverage, not author-facing
      // questions. Only name the cited files; don't repeat positive preludes.
      if (section === "question" || uncertainty.test(text)) {
        // A historical gap verdict may contain the only surviving description of
        // the missing material. It is not another question or proof of a defect.
        const missing = /(?:未展示|未显示|未读取|未提供)的([^，。；;！？?\n]{2,100})/u.exec(text);
        if (missing) add("materials", `未见${missing[1]}。`);
        if (repeated(text, true, owners)) continue;
        if (entry.kind) section = "question";
      } else if (section === "note" && repeated(text, false, owners)) {
        continue;
      } else if (
        entry.kind &&
        !qualification.test(text) &&
        ((entry.origin === "verdict" && section === "note") || clean.test(text))
      ) {
        section = "checked";
      }
    } else if (!authoritative && section === "concern" && repeated(text, false, owners)) {
      continue;
    }
    if (seen.has(text)) continue;
    seen.add(text);
    if (section === "checked") {
      for (const { location } of entry.citations) {
        const leaf = location
          .split(/[/\\]/)
          .at(-1)
          ?.replace(/(?::\d+(?:[–-]\d+)?)?(?:（修改[前后]）)?$/, "");
        if (leaf) checked.add(leaf);
      }
      continue;
    }
    const places = citedPlaces(entry.citations);
    if (!places && (section === "finding" || section === "minor")) section = "conditional";
    const cite =
      places &&
      section !== "materials" &&
      (section !== "note" || entry.origin === "problem" || entry.origin === "followUp");
    // A rationale's citations describe its reviewed scope; they do not
    // establish the missing behavior or belong to an uncited pending item.
    const label = section === "question" && !authoritative ? "该段所引材料" : "依据";
    add(section, cite ? `${text}\n${label}：${places}` : text);
  }
  const decision = groups.has("finding")
    ? "建议处理已定位的问题后再决定是否合并。"
    : groups.has("question") || groups.has("conditional")
      ? "建议补审后再决定是否合并。"
      : groups.has("concern") || groups.has("minor") || groups.has("existing")
        ? "建议先复核下列发现。"
        : groups.has("author")
          ? "合并前仍需作者决定。"
          : "结论限于已检查的材料。";
  const body = [
    groups.size || checked.size ? `结论：${decision}这是部分评价。` : invalidEvaluationMessage,
  ];
  for (const [section, title] of Object.entries(sections)) {
    const lines = groups.get(section as Section);
    if (lines?.size) body.push(`${title}\n• ${[...lines].join("\n• ")}`);
  }
  if (scope?.trim()) add("materials", scope.trim().replace(/^材料范围[:：]\s*/, ""));
  const materials = groups.get("materials");
  if (materials?.size) body.push(`缺失的审查材料\n${[...materials].join("\n")}`);
  if (checked.size)
    body.push(
      `已静态查看：${[...checked].slice(0, 3).join("、")}${checked.size > 3 ? " 等文件" : ""}的所引片段；没有另外列出具体问题。`,
    );
  return body.join("\n\n");
}
