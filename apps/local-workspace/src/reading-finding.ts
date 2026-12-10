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

export function renderFinding(
  problem: CodeProblem,
  sources: ReadonlyMap<string, CodeSourceItem>,
  comparison: boolean,
  paragraph?: string,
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
  const prose = [
    comparison ? `${attribution[problem.attribution]}：${title}` : title,
    body,
    rationale,
  ];
  // Keep the recorded paragraph intact if it adds anything. Removing a repeated
  // sentence in isolation could detach a qualification from its premise.
  if (paragraph && paragraph !== body && paragraph !== problem.rationale.trim()) {
    for (const sentence of rationale.split(boundary)) shown.add(sentence.trim());
    if (paragraph.split(boundary).some((s) => s.trim() && !shown.has(s.trim())))
      prose.push(paragraph);
  }
  const notShown = (place: string) => {
    // Do not mistake src/reader.ts:12 for reader.ts:1 in prose.
    const literal = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mention = new RegExp(`(?<![\\w./\\\\-])${literal}(?![\\w/\\\\–-])`);
    return !prose.some((line) => line && mention.test(line));
  };
  const places = [...citedPlaces].filter(notShown);
  const extra: string[] = [];
  for (const id of unlocated) {
    const source = sources.get(id);
    if (!source) extra.push(id);
    else {
      const place = placeOf(source, source.startLine, source.endLine, sources);
      if (notShown(place)) extra.push(`${place}（${source.version}）`);
    }
  }
  return [
    reference ? "引用了意见或要求，尚待独立核实：" : "",
    ...prose,
    extra.length ? `依据材料：${extra.join("；")}` : "",
    places.length ? `位置：${places.join("；")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
