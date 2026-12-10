import { type CodeSourceItem, codeSourceLines } from "@lorelum/judge-protocol";

const journal = /(?:^|\/)(?:_?journal|changelog|manifest)\.(?:json|ya?ml|xml|sql)$/i;

/** Keep registration files in the affected migration tree, including unchanged sibling backends. */
export function migrationJournals(
  changed: Iterable<string>,
  inventory: Iterable<string>,
): string[] {
  const roots = new Set<string>();
  const direct = new Set<string>();
  for (const path of changed) {
    const migrations = /^(?:.*\/)?(?:migrations?|migrate)\//i.exec(path);
    if (!migrations && !/\.sql$/i.test(path)) continue;
    const directory = path.slice(0, path.lastIndexOf("/") + 1);
    direct.add(directory);
    roots.add(migrations?.[0] ?? directory);
  }
  if (!roots.size) return [];
  const matches: string[] = [];
  const siblings: string[] = [];
  for (const path of inventory) {
    if (!journal.test(path)) continue;
    // Walk the ancestors, rather than scanning every changed directory per file.
    let dir = path.lastIndexOf("/");
    for (;;) {
      const prefix = path.slice(0, dir + 1);
      // A top-level SQL file does not make every manifest in a monorepo a
      // migration ledger. At root, consider only the root or its meta folder.
      if (dir < 0 && path.includes("/") && !/^meta\/[^/]+$/i.test(path)) break;
      if (direct.has(prefix)) {
        matches.push(path);
        break;
      }
      if (roots.has(prefix)) {
        siblings.push(path);
        break;
      }
      if (dir <= 0) break;
      dir = path.lastIndexOf("/", dir - 1);
    }
  }
  return matches.concat(siblings);
}

export interface ChangeWindow {
  startLine: number;
  endLine: number;
  changeLine: number;
}
export interface DiffBounds {
  commonPrefix: number;
  commonSuffix: number;
  oldSpan: number;
  newSpan: number;
}

/** Boundary windows of the actual old/new text, not a semantic regression detector.
 * Keep each side's own line numbers across insertions and deletions. Two distant
 * edits (e.g. an import and a rewritten handler) must not become one huge read. */
export function comparisonWindows(
  before: CodeSourceItem,
  after: CodeSourceItem,
): { old: ChangeWindow[]; new: ChangeWindow[]; diff: DiffBounds } {
  const old = codeSourceLines(before.text),
    head = codeSourceLines(after.text);
  const common = Math.min(old.length, head.length);
  let prefix = 0,
    suffix = 0;
  while (prefix < common && old[prefix] === head[prefix]) prefix++;
  while (
    suffix < common - prefix &&
    old[old.length - suffix - 1] === head[head.length - suffix - 1]
  )
    suffix++;
  const windows = (lines: string[]): ChangeWindow[] => {
    if (!lines.length || (prefix === old.length && prefix === head.length)) return [];
    const result: ChangeWindow[] = [];
    for (const offset of [prefix, lines.length - suffix - 1]) {
      const line = Math.max(1, Math.min(lines.length, offset + 1));
      let start = Math.max(1, line - 6),
        end = Math.min(lines.length, line + 8);
      // Don't let a single giant adjacent line (license, minified data) hide
      // the actual change in an otherwise short, numbered range.
      for (let i = line - 1; i >= start; i--)
        if (lines[i - 1]!.length > 800) {
          start = i + 1;
          break;
        }
      for (let i = line + 1; i <= end; i++)
        if (lines[i - 1]!.length > 800) {
          end = i - 1;
          break;
        }
      const previous = result.at(-1);
      if (previous && start <= previous.endLine + 1)
        previous.endLine = Math.max(previous.endLine, end);
      else result.push({ startLine: start, endLine: end, changeLine: line });
    }
    return result;
  };
  return {
    old: windows(old),
    new: windows(head),
    // The middle can contain unchanged lines. A zero span means this side has only an anchor.
    diff: {
      commonPrefix: prefix,
      commonSuffix: suffix,
      oldSpan: old.length - prefix - suffix,
      newSpan: head.length - prefix - suffix,
    },
  };
}
