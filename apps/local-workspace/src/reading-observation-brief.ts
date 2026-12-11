import { type ChangeCoverage, staticReviewFooter } from "./reading-material-gaps.js";
import type { ReviewObservation } from "./review-validity.js";

const headings = {
  finding: "已定位的问题（限于所列条件和材料）",
  question: "审查方还需核实",
  author: "需要作者决定",
  coverage: "尚未覆盖",
  conditional: "依据或条件仍待核实",
  concern: "需要关注的评价项",
  minor: "影响较小的发现",
  existing: "其他问题（与本次改动的关系见归因）",
  followUp: "既有意见的复查结果",
  note: "审查观察",
  legacy: "历史观察（依据待核实）",
} as const;

type Section = keyof typeof headings;
export type ObservationBrief = {
  lead: string;
  sections: { heading: string; entries: readonly string[] }[];
  notes: readonly string[];
};

function sectionOf(entry: ReviewObservation): Section {
  if (!entry.origin || !entry.kind) return "legacy";
  if (entry.origin === "pending") return entry.kind;
  if (entry.reference || entry.disputed) return "conditional";
  if (entry.origin === "followUp") return "followUp";
  if (entry.origin === "problem" && entry.kind === "note") return "existing";
  if (entry.origin === "problem" && !entry.citations.length) return "conditional";
  return entry.kind;
}

export function observationBrief(
  observations: readonly ReviewObservation[],
  {
    partial,
    stopped,
    coverage,
    notes,
  }: {
    partial: boolean;
    stopped?: string;
    coverage?: ChangeCoverage | string | undefined;
    notes: readonly string[];
  },
): ObservationBrief {
  const groups = new Map<Section, Set<string>>();
  for (const entry of observations) {
    const section = sectionOf(entry);
    const places = new Set(entry.citations.map(({ location }) => location));
    const text = [
      entry.reference ? "引用了意见或要求，尚待独立核实。" : "",
      entry.disputed ? "所引材料存在冲突，尚待核实。" : "",
      entry.text,
      places.size ? `所引材料：${[...places].join("；")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const group = groups.get(section);
    if (group) group.add(text);
    else groups.set(section, new Set([text]));
  }
  const decision =
    groups.has("question") || groups.has("conditional")
      ? "建议补充依据后再作判断。"
      : groups.has("finding")
        ? "建议处理下列已定位的问题。"
        : "结论限于已检查的材料。";
  return {
    lead: stopped
      ? `${stopped}以下仅是停止前取得的观察。`
      : `${partial ? "这是部分评价。" : "审查结论："}${decision}`,
    sections: (Object.keys(headings) as Section[]).flatMap((key) => {
      const entries = groups.get(key);
      return entries ? [{ heading: headings[key], entries: [...entries] }] : [];
    }),
    notes: [...notes.filter(Boolean), staticReviewFooter(coverage)],
  };
}

export function observationText({ lead, sections, notes }: ObservationBrief): string {
  return [
    lead,
    ...sections.map(({ heading, entries }) => `${heading}\n• ${entries.join("\n• ")}`),
    ...notes,
  ].join("\n\n");
}
