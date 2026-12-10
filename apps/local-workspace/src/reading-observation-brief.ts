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
  /[?？]|是否|能否|无法(?:判定|确定|确认)|取决于|\b(?:whether|unclear|unknown)\b/i;
const contrast = /(?:[；;，,。]\s*)(?:但(?:是)?|然而|不过|but\b|however\b)[，,]?\s*/i;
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

// Exact repeats need no language model. For paraphrases require *both* a common
// basis and several shared content words. Apply only to secondary commentary:
// two structured questions/findings on one file remain independent records.
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const incidental =
  /^(?:是否|能否|如果|可能|需要|无法|确认|核实|取决|没有|发现|问题|材料|代码|审查|所示|the|this|that|with|from|whether|when|could|would|should|does|not|for|and|are|has|may|have|been)$/i;
function vocabulary(text: string) {
  const words = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(text.toLowerCase()))
    if (isWordLike && segment.length > 1 && !incidental.test(segment)) words.add(segment);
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
  ids: Set<string>;
}
function repeated(text: string, entry: ReviewObservation, owners: Topic[]) {
  let words: Set<string> | undefined;
  for (const owner of owners) {
    if (owner.text === text || owner.lines.has(text)) return true;
    // A new explicit question can share an entire setup (file, operation,
    // caller) with a pending item but ask about a different consequence.
    // Only trade indirect commentary for its authoritative question.
    if (/[?？]/.test(text) || !entry.citations.some((c) => owner.ids.has(c.evidenceId))) continue;
    words ??= vocabulary(text);
    let common = 0;
    for (const word of words) if (owner.words.has(word)) common++;
    if (common >= 4 && common >= Math.min(words.size, owner.words.size) / 3) return true;
  }
  return false;
}
function topic(entry: ReviewObservation) {
  return {
    text: entry.text,
    lines: new Set(sentences(entry.text).map((s) => s.trim())),
    words: vocabulary(entry.text),
    ids: new Set(entry.citations.map((c) => c.evidenceId)),
  };
}

function citedPlaces(citations: ReviewObservation["citations"]) {
  const ids = new Map<string, Set<string>>();
  for (const { location, evidenceId } of citations) {
    if (!location || !evidenceId) continue;
    const group = ids.get(location);
    if (group) group.add(evidenceId);
    else ids.set(location, new Set([evidenceId]));
  }
  // Prefer an anchored location, retaining both sides when a comparison was cited.
  const locations = [...ids.keys()].sort((a, b) => Number(/:\d+/.test(b)) - Number(/:\d+/.test(a)));
  const first = locations[0];
  if (!first) return "";
  const otherSide = first.includes("（修改后）")
    ? "（修改前）"
    : first.includes("（修改前）")
      ? "（修改后）"
      : undefined;
  const second = (otherSide && locations.find((s) => s.includes(otherSide))) || locations[1];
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
  for (const entry of entries.sort((a, b) => priority(a) - priority(b))) {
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
      const split = contrast.exec(text);
      if (
        split &&
        uncertainty.test(text.slice(split.index)) &&
        !qualification.test(text.slice(0, split.index))
      )
        text = text.slice(split.index + split[0].length);
      if (section === "question" || uncertainty.test(text)) {
        // A historical gap verdict may contain the only surviving description of
        // the missing material. It is not another question or proof of a defect.
        const missing = /(?:未展示|未显示|未读取|未提供)的([^，。；;！？?\n]{2,100})/u.exec(text);
        if (missing) add("materials", `未见${missing[1]}。`);
        if (!text.includes("\n") && repeated(text, entry, owners)) continue;
        if (entry.kind) section = "question";
      } else if (section === "note" && owners.some((owner) => owner.lines.has(text))) {
        continue;
      } else if (
        entry.origin === "verdict" &&
        section === "note" &&
        (split || qualification.test(text))
      ) {
        section = "concern";
      } else if (
        entry.kind &&
        !qualification.test(text) &&
        ((entry.origin === "verdict" && section === "note" && !split) || clean.test(text))
      ) {
        section = "checked";
      }
    } else if (!authoritative && section === "concern" && repeated(text, entry, owners)) {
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
    add(section, cite ? `${text}\n依据：${places}` : text);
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
