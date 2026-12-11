import { posix } from "node:path";
import {
  type CodeSourceItem,
  codeSourceLines,
  projectCodeSource,
  type SourceSnapshot,
} from "@lorelum/judge-protocol";
import { githubComparisonPriority } from "../sources/github-order.js";
import {
  type ChangeWindow,
  comparisonWindows,
  type DiffBounds,
  migrationJournals,
} from "../sources/pull-context.js";
import type { SourceReadRequest } from "../sources/types.js";
import { pathInventory } from "./path-inventory.js";
import type { ContextSelection } from "./prepare-validation.js";
import { githubEvidenceOrder } from "./pull-evidence.js";

function codePreview(item: CodeSourceItem, windows: ChangeWindow[] | undefined, limit: number) {
  if (windows?.length && item.text.length > limit) {
    const lines = codeSourceLines(item.text);
    const first = windows[0]!;
    // Begin on the changed line rather than truncating an unchanged preamble.
    // Every displayed line retains its original number on THIS side.
    const text = lines.slice(first.changeLine - 1, first.endLine).join("\n");
    return projectCodeSource({
      ...item,
      startLine: first.changeLine,
      text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""),
    });
  }
  return projectCodeSource({
    ...item,
    text: item.text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""),
  });
}

// Navigational hints from retained text, never invented locations or findings.
// The last few comparisons often include an unchanged consumption/check well
// outside both the syntax preamble and the changed windows. For a prose
// contract, section headings are a better locator than guesses at line ranges.
function tailLocations(item: CodeSourceItem) {
  if (item.text.length <= 960 || (item.role !== "target" && item.role !== "context")) return;
  const prose = /\.(?:mdx?|rst|adoc)$/i.test(item.path);
  if (!prose && githubComparisonPriority(item.path) !== 0) return;
  const locations: [number, string][] = [];
  const lines = codeSourceLines(item.text);
  for (let i = lines.length - 1; i >= 0 && locations.length < 4; i--) {
    const line = lines[i]!.trim();
    if (
      prose
        ? /^#{1,6}\s+\S|^={1,6}\s+\S/.test(line)
        : !/^(?:\/\/|\/\*|\*|#|--)/.test(line) && /[!=]=|<>/.test(line)
    )
      locations.push([item.startLine + i, line.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "")]);
  }
  return locations.length ? locations.reverse() : undefined;
}

// Selection hints only, not a module resolver. Never turn source text into a
// read outside the pinned inventory. Include imports below the preview cutoff.
function relativeImportCandidates(item: CodeSourceItem, inventory: ReadonlySet<string>) {
  const candidates = new Set<string>();
  const compatibility = new Set<string>();
  let gate: SourceReadRequest | undefined;
  const directory = posix.dirname(item.path);
  const imports =
    /\b(?:import\s+(?:[{}\w$*,\s]{1,400}?\s+from\s*)|from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](\.{1,2}\/[^"'\r\n]{1,240})["']/g;
  for (const match of item.text.matchAll(imports)) {
    const path = posix.join(directory, match[1]!);
    const ext = posix.extname(path);
    const mapped = path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    const variants = ext
      ? [path, mapped]
      : [".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"].map(
          (suffix) => path + suffix,
        );
    for (const candidate of variants) {
      if (inventory.has(candidate)) {
        if (/version|compatib/i.test(match[0]) && compatibility.size < 8)
          compatibility.add(candidate);
        // Search only a named value import in its exact pinned module. A
        // type-only import or a suggestive filename is not a runtime gate.
        if (!gate && !/^import\s+type\b/.test(match[0])) {
          const names = /^import\s*\{([^}]+)\}/.exec(match[0])?.[1];
          const symbol = names
            ?.split(",")
            .map((name) => name.trim().split(/\s+/)[0]!)
            .find((name) => /^[\w$]+$/.test(name) && /version|compatib/i.test(name));
          if (symbol && symbol.length <= 256)
            gate = { kind: "search", path: candidate, side: item.side, query: symbol };
        }
        if (candidates.size < 8) candidates.add(candidate);
        break;
      }
    }
  }
  return { paths: [...new Set([...compatibility, ...candidates])].slice(0, 8), gate };
}

/** One busy directory must not hide entire production entry points elsewhere. */
function pullPaths(
  source: SourceSnapshot,
  changedDirectories: ReadonlySet<string>,
  imports: ReadonlySet<string>,
) {
  const journals = new Set(
    migrationJournals(
      source.items.filter(({ role }) => role === "target").map(({ path }) => path),
      source.discovered,
    ),
  );
  const changedNames = new Set(
    source.items
      .filter((item) => item.role === "target")
      .map((item) => posix.basename(item.path, posix.extname(item.path))),
  );
  const counts = new Map<string, number>();
  const rows = source.discovered.map((path) => {
    const directory = path.slice(0, path.lastIndexOf("/") + 1);
    // Filename conventions suggest which test to read, not which contract it proves.
    const stem = posix.basename(path, posix.extname(path));
    const testSubject = stem.replace(/(?:\.(?:test|spec)|_test)$/, "").replace(/^test_/, "");
    const companionTest = testSubject !== stem && changedNames.has(testSubject);
    const tier =
      imports.has(path) || journals.has(path) || companionTest
        ? 0
        : githubComparisonPriority(path) + 1;
    const key = `${tier}:${directory}`;
    const rank = counts.get(key) ?? 0;
    counts.set(key, rank + 1);
    return { path, tier, rank, nearby: changedDirectories.has(directory) };
  });
  rows.sort((a, b) => a.tier - b.tier || a.rank - b.rank || Number(b.nearby) - Number(a.nearby));
  return rows.map(({ path }) => path);
}

export function pullSelectionInput(
  source: SourceSnapshot,
  focusedIds: ReadonlySet<string>,
  budget: number,
  pullUrl: string,
  formalBudget: number,
  saved: boolean,
) {
  const priority = new Set(focusedIds);
  const fragment = new URL(pullUrl).hash;
  const changedDirectories = new Set<string>();
  const baselines = new Map<string, CodeSourceItem>();
  for (const item of source.items) {
    if (
      item.role === "requirement" ||
      item.provenance === "provided" ||
      (fragment && item.path.endsWith(fragment))
    )
      priority.add(item.id);
    if (!saved && item.role === "target" && githubComparisonPriority(item.path) === 0)
      changedDirectories.add(item.path.slice(0, item.path.lastIndexOf("/") + 1));
    if (item.role === "target" && item.complete && item.side === "old")
      baselines.set(item.path, item);
  }
  const windows = new Map<string, ChangeWindow[]>();
  const differences = new Map<string, DiffBounds>();
  const pairedReads: SourceReadRequest[][] = [];
  const overBudget =
    !saved && source.items.reduce((n, item) => n + item.text.length, 0) > formalBudget;
  for (const head of source.items) {
    if (head.role !== "target" || head.side !== "new" || !head.complete) continue;
    const old = baselines.get(head.path);
    if (!old) continue;
    const ranges = comparisonWindows(old, head);
    windows.set(old.id, ranges.old);
    windows.set(head.id, ranges.new);
    differences.set(head.id, ranges.diff);
    if (!overBudget || Math.max(old.text.length, head.text.length) < formalBudget / 8) continue;
    // Reserve the actual reader-issued evidence IDs for the formal review.
    // Use the trailing window first: an earlier edit is commonly just an import.
    for (let offset = 1; offset <= Math.max(ranges.new.length, ranges.old.length); offset++) {
      const next = ranges.new[Math.max(0, ranges.new.length - offset)];
      const previous = ranges.old[Math.max(0, ranges.old.length - offset)];
      if (!next || !previous) continue;
      pairedReads.push(
        (
          [
            [old, previous],
            [head, next],
          ] as const
        ).map(([item, range]) => ({
          kind: "read",
          path: item.path,
          side: item.side,
          startLine: range.startLine,
          endLine: range.endLine,
        })),
      );
    }
  }
  const discovered = saved ? undefined : new Set(source.discovered);
  const imports = new Set<string>();
  const gateReads = new Map<string, SourceReadRequest[]>();
  const items = [];
  const previews: string[] = [];
  let inventoryLeft = 10_000;
  let previewLeft = budget;
  const ordered = githubEvidenceOrder(source.items, priority);
  const inventoryRow = (item: CodeSourceItem) => {
    const baseline = item.side === "new" ? baselines.get(item.path) : undefined;
    return {
      id: item.id,
      path: item.path,
      role: item.role,
      side: item.side,
      startLine: item.startLine,
      endLine: item.endLine,
      complete: item.complete,
      ...(baseline ? { baselineId: baseline.id } : {}),
    };
  };
  // Reserve the compact selector before spending space on import hints or line
  // previews. Otherwise the earlier files can make a collected caller unselectable.
  const candidates = ordered.map((item) => {
    const compact = inventoryRow(item);
    let reserved = 0;
    if (
      priority.has(item.id) ||
      (item.role === "target" && item.side === "new" && githubComparisonPriority(item.path) === 0)
    ) {
      const cost = JSON.stringify(compact).length + 1;
      if (cost <= inventoryLeft) {
        inventoryLeft -= cost;
        reserved = cost;
      }
    }
    return { item, compact, reserved };
  });
  for (const { item, compact, reserved } of candidates) {
    // Selection promotes already-collected bytes without spending a read slot.
    // Path/side alone cannot distinguish multiple excerpts of the same revision.
    const hints =
      discovered && item.side !== "current" && /\.[cm]?[jt]sx?$/i.test(item.path)
        ? relativeImportCandidates(item, discovered)
        : undefined;
    const dependencies = hints?.paths ?? [];
    if (hints?.gate && windows.has(item.id)) {
      const pair = gateReads.get(item.path) ?? [];
      pair.push(hints.gate);
      gateReads.set(item.path, pair);
    }
    for (const dependency of dependencies) imports.add(dependency);
    const row = {
      ...compact,
      tailLocations: inventoryLeft > 600 ? tailLocations(item) : undefined,
      ...(differences.has(item.id) ? { diff: differences.get(item.id) } : {}),
      ...(windows.get(item.id)?.length ? { changeWindows: windows.get(item.id) } : {}),
      ...(dependencies.length ? { importCandidates: dependencies } : {}),
    };
    const available = inventoryLeft + reserved;
    const size = JSON.stringify(row).length + 1;
    const cost = size <= available ? size : reserved || JSON.stringify(compact).length + 1;
    if (cost > available) continue;
    inventoryLeft = available - cost;
    const index = items.push(size <= available ? row : compact) - 1;
    if (previewLeft <= 0) continue;
    // A large first file must not eat every other candidate's preview.
    const limit = Math.min(previewLeft, item.role === "requirement" ? 4_000 : 960);
    const preview = `items[${index}]:\n${codePreview(item, windows.get(item.id), limit)}`;
    previews.push(preview);
    previewLeft -= preview.length + 2;
  }
  return {
    pairedReads: [...gateReads.values(), ...pairedReads],
    inventory: {
      items,
      unlistedItems: source.items.length - items.length,
      ...(saved
        ? {
            pinnedComparison: source.comparisons.map(({ source: url, base, head, mergeBase }) => ({
              url,
              base,
              head,
              mergeBase,
            })),
          }
        : pathInventory(pullPaths(source, changedDirectories, imports), 12_000)),
      omittedCount: source.omitted.length,
      issueCodes: [...new Set(source.issues.map(({ code }) => code))],
    },
    evidence: [{ id: "source-previews", status: "present" as const, text: previews.join("\n\n") }],
  };
}

export const PULL_PREPARATION_GUIDANCE = [
  "This is context selection. items[n] excerpts are previews, not full files or complete diffs. Some paths may not be listed. Choose decisive reads together, including unchanged callers and baseline code. A listing alone does not supply code to review. Do not infer that unpreviewed code is absent.",
  "Use importCandidates as path hints, not proof. Read the implementation of imported validators, not just the call. Trace the unchanged production consumer, including other directories/packages. If its filename is unclear, literal-search the narrowest listed production directory for the symbol. A search inspects at most 24 pinned files and adds at most 4 items. Without line bounds a single-line literal yields up to 12 lines either side of the last hit per file. This is not a complete call graph.",
  "Try to disprove the proposed failure: inspect the actual production consumer, relevant tests, and recovery/compatibility paths that could contradict it. A test source is evidence of an expectation, not proof it ran or passed.",
  "changeWindows are original line ranges bounding textual differences on each side, not proof of a behavioral regression. Compare the corresponding symbol, its checks and caller on both pins. For a large implementation use the relevant windows rather than requesting the entire pair. Resolve old and new imports on their own sides when compatibility logic moved.",
  "diff is factual whole-line comparison of the captured sides (equal prefix and suffix, old/new middle lengths). A middle can contain unchanged lines; a zero-length middle is an insertion/deletion anchor, not code on that side.",
  "Prioritize consequential missing links over secondary cleanup. For a stored aggregate, read the writer's unit, the production reader's comparison/reuse or invalidation branch, and the spec section defining the unit when it matters. For cost, inspect the query projection, whether rows are materialized or counted by the database, and how often the caller executes it. Do not assume row width, frequency or mismatch. Before asking about duplicate or missing results inspect the actual grouping, filter or fallback.",
  "A file's collected startLine/endLine are not preview coverage. tailLocations are original line numbers and short prefixes of selected comparisons or headings, not findings. If one can settle the question, request a small surrounding range on that exact path/side (also for an already partially shown file). Otherwise search the exact pinned path for a distinctive field or reader symbol from the source. For a referenced spec search its relevant heading/term; do not promote speculative prose to a requirement.",
  "For migrations compare the old and new registration of each affected backend, including unchanged sibling journals. Inspect the version gate and runner before claiming upgrade behavior. Batch complementary reads now; a partial manifest cannot establish a missing entry elsewhere.",
];

export function addPullFallbackReads(
  selected: ContextSelection,
  fallbacks: readonly SourceReadRequest[][],
  maxReads: number,
): ContextSelection {
  const reads = selected.reads.slice(0, maxReads);
  // Fill otherwise-unused slots with a gate's actual implementation and
  // bounded changed windows. Explicit caller selections always take precedence.
  for (const fallback of fallbacks) {
    const pair = fallback.filter(
      (range) =>
        !reads.some(
          ({ request }) =>
            request.path === range.path &&
            (request.side === "old" ? "old" : "new") === range.side &&
            (range.kind === "search"
              ? request.kind === "read" ||
                (request.kind === "search" && request.query === range.query)
              : request.kind === "read" &&
                request.startLine === range.startLine &&
                request.endLine === range.endLine),
        ),
    );
    if (pair.length > maxReads - reads.length) continue;
    for (const request of pair) reads.push({ session: 0, request });
  }
  return { ...selected, reads };
}
