import type { CodeProblem, CodeSourceItem } from "@lorelum/judge-protocol";

const attribution = {
  introduced: "本次改动引入",
  amplified: "本次改动加重或暴露了原有问题",
  pre_existing: "改动前已存在",
  undetermined: "不能确定是否由本次改动引起",
  not_applicable: "不归因于本次改动",
} as const;

type Citation = { source: CodeSourceItem; place: string; text: string };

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

// Recognize a narrow, verifiable historical case: an exported discriminated union, matching
// wire examples and a divergent description of the same field. Never pick a winner by path.
function contractDirection(problem: CodeProblem, citations: Citation[]): string | undefined {
  // Only connect response examples to a response contract. Identically named fields on a
  // request, another message or an unspecified object are not evidence of the same API.
  const response = /响应|回包|\b(?:response|reply|stdout)\b/i;
  if (!/冲突|不一致|不符|矛盾|mismatch|conflict|disagree/i.test(problem.rationale)) return;
  const declaration =
    /^\s*export\s+type\s+\w*(?:Response|Reply)\s*=\s*\|?\s*\{[^{}]*\}(?:\s*\|\s*\{[^{}]*\})+\s*;/m;
  const contracts = citations.filter(
    ({ source, text }) => /\.[cm]?tsx?$/i.test(source.path) && declaration.test(text),
  );
  const contract = contracts[0];
  const union = contract?.text.match(declaration)?.[0];
  if (!union || !contract || contracts.length !== 1 || contract.source.side === "old") return;
  const namedResponses = new Set(
    [problem.rationale, ...citations.map((c) => c.text)].flatMap(
      (text) => text.match(/\b[A-Z]\w*(?:Reply|Response)\b/g) ?? [],
    ),
  );
  if (namedResponses.size !== 1) return;
  const fields = new Map<string, Set<string>>();
  for (const [, field, value] of union.matchAll(
    /\b(?:readonly\s+)?(\w+)\s*:\s*["']([\w-]+)["']\s*[;,}]/g,
  )) {
    if (!field || !value) continue;
    if (!fields.has(field)) fields.set(field, new Set());
    fields.get(field)?.add(value);
  }
  const directions: string[] = [];
  const claims = problem.rationale.split(/[；;。！？\n]/);
  for (const [field, values] of fields) {
    if (values.size < 2) continue;
    const mentions = new RegExp(`\\b${field}\\b`);
    // Require the recorded explanation itself to connect each role to its exact quoted
    // values. Examples that happen to share the same field are not a new finding.
    const describes = (claim: string, expected: Set<string>) => {
      const cited = new Set(
        Array.from(
          claim.matchAll(new RegExp(`\\b${field}\\s*:\\s*["']?([\\w-]+)`, "g")),
          (m) => m[1],
        ),
      );
      return cited.size === expected.size && [...expected].every((v) => cited.has(v));
    };
    if (
      !claims.some(
        (c) =>
          /类型|type\b/i.test(c) &&
          /示例|文档|example|guide/i.test(c) &&
          !/请求|\brequest\b/i.test(c) &&
          describes(c, values),
      )
    )
      continue;
    const examples = new Set<string>();
    let divergent: Citation | undefined;
    let ambiguous = false;
    for (const citation of citations) {
      if (citation === contract || !mentions.test(citation.text)) continue;
      const { source, text } = citation;
      if (
        !response.test(text) ||
        /请求|\brequest\b/i.test(text) ||
        source.version !== contract.source.version ||
        source.side !== contract.source.side ||
        source.path === contract.source.path
      ) {
        ambiguous = true;
        break;
      }
      const wire = new Set(
        Array.from(text.matchAll(new RegExp(`"${field}"\\s*:\\s*"([\\w-]+)"`, "g")), (m) => m[1]),
      );
      const description = new Set(
        Array.from(
          text.matchAll(new RegExp(`^\\s*${field}:\\s*([\\w-]+)\\s*$`, "gm")),
          (m) => m[1] ?? "",
        ),
      );
      if (wire.size === values.size && [...values].every((v) => wire.has(v)) && !description.size) {
        examples.add(source.path);
      } else if (
        !divergent &&
        !wire.size &&
        /\.md$/i.test(source.path) &&
        description.size === values.size &&
        [...description].every((v) => v && !values.has(v)) &&
        claims.some(
          (c) =>
            response.test(c) && /文档|说明|设计|design|guide/i.test(c) && describes(c, description),
        )
      ) {
        divergent = citation;
      } else {
        ambiguous = true;
        break;
      }
    }
    if (examples.size && divergent && !examples.has(divergent.source.path) && !ambiguous) {
      directions.push(
        `如果这些材料描述的是同一响应，按公开类型和响应示例，建议将 ${divergent.place} 的 ${field} 写法对齐为 ${[...values].join(" / ")}。`,
      );
    }
  }
  return directions.length === 1 ? directions[0] : undefined;
}

export function renderFinding(
  problem: CodeProblem,
  sources: ReadonlyMap<string, CodeSourceItem>,
  comparison: boolean,
): string {
  const citations: Citation[] = [];
  const evidence = new Set(problem.evidenceIds);
  const unlocated = new Set(evidence);
  const reference = problem.evidenceIds.some((id) => {
    const role = sources.get(id)?.role;
    return role === "opinion" || role === "requirement";
  });
  for (const { itemId, startLine, endLine } of problem.locations) {
    const source = sources.get(itemId);
    if (!source) continue;
    unlocated.delete(itemId);
    const place = placeOf(source, startLine, endLine, sources);
    if (citations.some((c) => c.source.id === itemId && c.place === place)) continue;
    const text =
      evidence.has(itemId) && startLine >= source.startLine && endLine <= source.endLine
        ? source.text
            .split(/\r\n?|\n/)
            .slice(startLine - source.startLine, endLine - source.startLine + 1)
            .join("\n")
        : "";
    citations.push({ source, place, text });
  }
  const title = problem.title.trim();
  const parts = new Set([problem.condition.trim(), problem.impact.trim()]);
  parts.delete(title);
  const body = [...parts]
    .filter(Boolean)
    .join(" ")
    .replace(/时[。.] /, "时，");
  // The rationale may contain the only link between the condition and the impact.
  // Keep its original sentences (including any recommendation) unless already displayed.
  const boundary = /(?<=[。！？\n])|(?<=[.!?])(?=\s)/;
  const shown = new Set([title, ...parts].flatMap((s) => s.split(boundary).map((t) => t.trim())));
  const rationale = problem.rationale
    .split(boundary)
    .filter((s) => !shown.has(s.trim()))
    .join("")
    .trim();
  const recorded = /(?:^|[。！？]\s*)(?:建议|请先核实|需先确认)[^。！？]+[。！？]?\s*$/.test(
    problem.rationale,
  );
  const action = reference || recorded ? undefined : contractDirection(problem, citations);
  const prose = [
    comparison ? `${attribution[problem.attribution]}：${title}` : title,
    body,
    rationale,
    action,
  ];
  const notShown = (place: string) => {
    // Do not mistake src/reader.ts:12 for reader.ts:1 in prose.
    const literal = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mention = new RegExp(`(?<![\\w./\\\\-])${literal}(?![\\w/\\\\–-])`);
    return !prose.some((line) => line && mention.test(line));
  };
  const places = citations.map(({ place }) => place).filter(notShown);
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
