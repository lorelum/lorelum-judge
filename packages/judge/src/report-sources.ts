import { stripVTControlCharacters } from "node:util";
import type { CodeLocation, CodeSourceItem } from "@lorelum/judge-protocol";

export function plain(value: string): string {
  return stripVTControlCharacters(value).replace(/\p{Cc}/gu, (character) =>
    character === "\n" || character === "\t" ? character : "",
  );
}

export function sourceName(item: CodeSourceItem): string {
  if (item.path === "snippet" && item.provenance === "provided") return "代码片段";
  if (item.path === "user" && item.role === "requirement") return "用户明确要求";
  if (item.role === "opinion" && item.path.startsWith("用户意见 "))
    return plain(item.text.split("\n")[0] ?? item.path);
  return plain(item.path);
}

export function locationText(
  location: CodeLocation,
  sources: ReadonlyMap<string, CodeSourceItem>,
): string {
  const item = sources.get(location.itemId);
  if (!item) return "位置无法核实";
  const side = item.side === "old" ? "（旧侧）" : item.side === "new" ? "（新侧）" : "";
  const lines =
    location.startLine === location.endLine
      ? `${location.startLine}`
      : `${location.startLine}–${location.endLine}`;
  return `${sourceName(item)}第 ${lines} 行${side}`;
}

/** The structured report retains each fragment ID. Prose cites distinct sources and sides. */
export function evidenceSummary(
  ids: readonly string[],
  sources: ReadonlyMap<string, CodeSourceItem>,
  maxNames = 3,
): string {
  const labels = new Set<string>();
  for (const id of ids) {
    const item = sources.get(id);
    if (!item) labels.add("引用资料无法解析");
    else {
      const side = item.side === "old" ? "（修改前）" : item.side === "new" ? "（修改后）" : "";
      labels.add(`${sourceName(item)}${side}`);
    }
  }
  const names = [...labels];
  return names.length > maxNames
    ? `${names.slice(0, maxNames).join("、")}等 ${names.length} 处来源`
    : names.join("、");
}
