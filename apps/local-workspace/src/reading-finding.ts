import type { CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";

export const attribution = {
  introduced: "本次改动引入",
  amplified: "本次改动加重或暴露了原有问题",
  pre_existing: "改动前已存在",
  undetermined: "不能确定是否由本次改动引起",
  not_applicable: "不归因于本次改动",
} as const;

function placeOf(
  source: CodeSourceItem,
  start: number,
  end: number,
  sources: ReadonlyMap<string, CodeSourceItem>,
): string {
  const range = end < start ? "" : start === end ? `:${start}` : `:${start}–${end}`;
  const side = source.side === "old" ? "（修改前）" : source.side === "new" ? "（修改后）" : "";
  const place = `${source.path}${range}${side}`;
  // A revision or context excerpt can cover the same lines on the same side.
  for (const other of sources.values()) {
    if (
      other.id !== source.id &&
      other.path === source.path &&
      other.side === source.side &&
      other.startLine <= start &&
      other.endLine >= end
    )
      return `${place} [${source.id}]`;
  }
  return place;
}

// A linked summary is another telling of the same finding, not a second finding.
// Keep recorded actions (including their conditions), not a second scenario or test plan.
export function adviceFrom(paragraph: string): string[] {
  return paragraph
    .split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/)
    .map((line) => line.trim())
    .filter((line) =>
      /^(?:(?:若|如果|如|仅当|当|除非|if\b|unless\b).+?[,，:：]\s*)?(?:建议|请|先核对|先确认|需先|可考虑|可将|应将|保持|要改的是|改为|改用|将.+改为|合并为|recommend\b|consider\b|check\b|confirm\b|use\b|replace\b|keep\b)/i.test(
        line,
      ),
    );
}

export function renderFinding(
  problem: CodeProblem,
  sources: ReadonlyMap<string, CodeSourceItem>,
  comparison: boolean,
  paragraph?: string,
  compact = false,
): string {
  const citedPlaces = new Set<string>();
  const unlocated = new Set(problem.evidenceIds);
  const reference = problem.evidenceIds.some((id) => {
    const role = sources.get(id)?.role;
    return role === "opinion" || role === "requirement";
  });
  for (const { itemId, startLine, endLine } of problem.locations) {
    const source = sources.get(itemId);
    if (!source) continue;
    unlocated.delete(itemId);
    citedPlaces.add(placeOf(source, startLine, endLine, sources));
  }
  const title = problem.title.trim();
  const parts = new Set([problem.condition.trim(), problem.impact.trim()]);
  parts.delete(title);
  const body = [...parts].filter(Boolean).join(" ");
  // The rationale may contain the only link between the condition and the impact.
  // Keep its original sentences (including any recommendation) unless already displayed.
  const boundary = /(?<=[。！？\n])|(?<=[.!?])(?=\s)/;
  const shown = new Set([title, ...parts].flatMap((s) => s.split(boundary).map((t) => t.trim())));
  const rationale = problem.rationale
    .split(boundary)
    .filter((s) => !shown.has(s.trim()))
    .join("")
    .trim();
  if (compact && citedPlaces.size) {
    const advice = paragraph ? adviceFrom(paragraph) : [];
    const lead = comparison ? `${attribution[problem.attribution]}：${title}` : title;
    const bySide = new Map<string, string>();
    for (const loc of problem.locations) {
      const source = sources.get(loc.itemId);
      if (source && !bySide.has(source.side))
        bySide.set(source.side, placeOf(source, loc.startLine, loc.endLine, sources));
    }
    return [
      ...new Set([
        lead,
        problem.condition.trim(),
        ...(advice.length ? advice : [problem.impact.trim(), rationale]),
      ]),
      `位置：${[...bySide.values()].join("；")}`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const prose = [
    comparison ? `${attribution[problem.attribution]}：${title}` : title,
    body,
    rationale,
  ];
  if (paragraph) {
    for (const sentence of rationale.split(boundary)) shown.add(sentence.trim());
    const actions = adviceFrom(paragraph).filter((action) => {
      if (shown.has(action)) return false;
      shown.add(action);
      return true;
    });
    if (actions.length) prose.push(actions.join(""));
  }
  const notShown = (place: string) => {
    // Do not mistake src/reader.ts:12 for reader.ts:1 in prose.
    const literal = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mention = new RegExp(`(?<![\\w./\\\\-])${literal}(?![\\w/\\\\–-])`);
    return !prose.some((line) => line && mention.test(line));
  };
  const places = [...citedPlaces].filter(notShown);
  const extra = new Map<string, string[]>();
  for (const id of unlocated) {
    const source = sources.get(id);
    const version = source?.version ?? "";
    const place = source ? placeOf(source, source.startLine, source.endLine, sources) : id;
    if (!notShown(place)) continue;
    const group = extra.get(version);
    if (group) group.push(place);
    else extra.set(version, [place]);
  }
  return [
    reference ? "引用了意见或要求，尚待独立核实：" : "",
    ...prose,
    ...Array.from(
      extra,
      ([version, places]) => `依据材料${version ? `（${version}）` : ""}：${places.join("；")}`,
    ),
    places.length ? `位置：${places.join("；")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
