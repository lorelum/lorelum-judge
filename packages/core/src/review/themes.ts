import { createHash } from "node:crypto";
import { formatModuleTitle, stemWithoutExtension } from "../source/classify.js";
import type { PrFileCategory, PrSnapshot, ReviewTier, ThemePlanItem } from "../types.js";
import { type ProjectedFileSlice, projectChangedFile } from "./projection.js";
import { estimateThemePromptOverheadChars } from "./prompt.js";

export interface UncoveredFileEntry {
  readonly path: string;
  readonly category: PrFileCategory;
  readonly reason: string;
}

export interface PlannedTheme extends ThemePlanItem {
  readonly slices: readonly ProjectedFileSlice[];
}

export interface ReviewPlan {
  readonly tier: ReviewTier;
  readonly planFingerprint: string;
  readonly themes: readonly PlannedTheme[];
  readonly uncovered: readonly UncoveredFileEntry[];
  readonly totalEstimatedChars: number;
}

export interface BuildReviewPlanOptions {
  /** 单主题编译后消息总字符预算上限（含系统提示词、PR 说明、focus 与代码片段） */
  readonly maxThemeChars?: number;
  /** 单文件投影上限，超过后不静默裁剪而是显式归入 uncovered */
  readonly maxSingleFileChars?: number;
  /** 单主题最多装入的变更文件数，避免主题过大分散注意力 */
  readonly maxFilesPerTheme?: number;
  /** 用户显式排查关注点，用于精确扣除单主题固定消息开销 */
  readonly focus?: string;
}

const DEFAULT_MAX_THEME_CHARS = 56_000;
const DEFAULT_MAX_SINGLE_FILE_CHARS = 46_000;
const DEFAULT_MAX_FILES_PER_THEME = 16;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function computePlanFingerprint(
  tier: ReviewTier,
  themes: readonly PlannedTheme[],
  uncovered: readonly UncoveredFileEntry[],
): string {
  const payload = JSON.stringify({
    tier,
    themes: themes.map((t) => ({ id: t.id, paths: t.paths })),
    uncovered: uncovered.map((u) => u.path),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

class UnionFind {
  private readonly parent: number[];
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(x: number): number {
    let root = x;
    while (this.parent[root] !== undefined && this.parent[root] !== root) {
      root = this.parent[root] ?? root;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur] ?? root;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function summarizeThemeTitle(
  slices: readonly ProjectedFileSlice[],
  fallbackCategory: PrFileCategory,
): string {
  const uniqueModules = [...new Set(slices.map((s) => s.moduleKey))].sort(compareText);
  const firstMod = uniqueModules[0] ?? "root";
  const secondMod = uniqueModules[1];
  if (uniqueModules.length === 1) {
    return formatModuleTitle(firstMod, fallbackCategory);
  }
  if (fallbackCategory === "test") return `关联测试（${slices.length} 个文件）`;
  if (fallbackCategory === "docs_config") return `文档与配置（${slices.length} 个文件）`;
  if (uniqueModules.length === 2 && secondMod) {
    return `${formatModuleTitle(firstMod, "core")} & ${formatModuleTitle(secondMod, "core")}`;
  }
  return `${formatModuleTitle(firstMod, "core")} 等 ${uniqueModules.length} 个模块`;
}

function topPackagePrefix(moduleKey: string): string {
  const parts = moduleKey.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : (parts[0] ?? "root");
}

/**
 * 对超预算连通分量按静态导入边优先做确定性 BFS 排序，使存在直接依赖的文件尽量相邻装箱，
 * 避免纯按字母序硬切把直接调用方与被调方拆散到不同主题。
 */
function orderByImportLocality(
  comp: readonly ProjectedFileSlice[],
  importsByPath: ReadonlyMap<string, readonly string[]>,
): ProjectedFileSlice[] {
  const sorted = [...comp].sort((a, b) => compareText(a.path, b.path));
  const idxByStem = new Map<string, number>();
  for (let i = 0; i < sorted.length; i++) {
    const slice = sorted[i];
    if (slice) idxByStem.set(stemWithoutExtension(slice.path), i);
  }

  const adj: number[][] = Array.from({ length: sorted.length }, () => []);
  for (let i = 0; i < sorted.length; i++) {
    const slice = sorted[i];
    if (!slice) continue;
    for (const targetStem of importsByPath.get(slice.path) ?? []) {
      const j = idxByStem.get(targetStem);
      if (j !== undefined && j !== i) {
        adj[i]?.push(j);
        adj[j]?.push(i);
      }
    }
  }
  for (const list of adj) list.sort((a, b) => a - b);

  const visited = new Uint8Array(sorted.length);
  const ordered: ProjectedFileSlice[] = [];
  for (let start = 0; start < sorted.length; start++) {
    if (visited[start]) continue;
    const queue = [start];
    visited[start] = 1;
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === undefined) break;
      const slice = sorted[cur];
      if (slice) ordered.push(slice);
      for (const next of adj[cur] ?? []) {
        if (!visited[next]) {
          visited[next] = 1;
          queue.push(next);
        }
      }
    }
  }
  return ordered;
}

function splitGroupByBudget(
  slices: readonly ProjectedFileSlice[],
  maxCodeChars: number,
  maxFilesPerTheme: number,
): ProjectedFileSlice[][] {
  const buckets: ProjectedFileSlice[][] = [];
  let current: ProjectedFileSlice[] = [];
  let currentChars = 0;

  for (const slice of slices) {
    const entryCost = slice.charCount + slice.path.length + 24;
    const wouldOverflow =
      current.length > 0 &&
      (currentChars + entryCost > maxCodeChars || current.length >= maxFilesPerTheme);
    if (wouldOverflow) {
      buckets.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(slice);
    currentChars += entryCost;
  }
  if (current.length > 0) buckets.push(current);
  return buckets;
}

/**
 * 零模型、100% 确定性的语义主题规划器。
 */
export function buildReviewPlan(
  snapshot: PrSnapshot,
  tier: ReviewTier,
  options: BuildReviewPlanOptions = {},
): ReviewPlan {
  const promptOverhead = estimateThemePromptOverheadChars(snapshot, options.focus);
  const maxThemeChars = options.maxThemeChars ?? DEFAULT_MAX_THEME_CHARS;
  const maxCodeChars = maxThemeChars - promptOverhead;
  if (maxCodeChars <= 0) {
    throw new RangeError(
      `固定提示词与用户关注点开销（${promptOverhead} 字符）已超过单主题预算上限（${maxThemeChars} 字符），无法规划审查主题。`,
    );
  }
  const maxSingleFileChars = Math.min(
    options.maxSingleFileChars ?? DEFAULT_MAX_SINGLE_FILE_CHARS,
    maxCodeChars,
  );
  const maxFilesPerTheme = options.maxFilesPerTheme ?? DEFAULT_MAX_FILES_PER_THEME;

  const uncovered: UncoveredFileEntry[] = snapshot.omitted.map((item) => ({
    path: item.path,
    category: item.category,
    reason: item.reason,
  }));

  const eligibleSlices: ProjectedFileSlice[] = [];
  const importsByPath = new Map<string, readonly string[]>();

  for (const file of snapshot.files) {
    if (tier === "fast" && file.category !== "core") {
      uncovered.push({
        path: file.path,
        category: file.category,
        reason:
          file.category === "test" ? "快速速览模式跳过测试文件" : "快速速览模式跳过文档与配置文件",
      });
      continue;
    }

    const slice = projectChangedFile(file);
    const sliceCost = slice.charCount + slice.path.length + 24;
    if (sliceCost > maxSingleFileChars) {
      uncovered.push({
        path: file.path,
        category: file.category,
        reason: `单文件变更投影超过本轮单主题上限（${slice.charCount} > ${maxSingleFileChars} 字符），未送入模型`,
      });
      continue;
    }

    eligibleSlices.push(slice);
    importsByPath.set(file.path, file.relativeImports);
  }

  const sortedUncovered = [...uncovered].sort((a, b) => compareText(a.path, b.path));

  if (eligibleSlices.length === 0) {
    return {
      tier,
      planFingerprint: computePlanFingerprint(tier, [], sortedUncovered),
      themes: [],
      uncovered: sortedUncovered,
      totalEstimatedChars: 0,
    };
  }

  // 小 PR 快速通道：全部文件放进 1 组即可完全覆盖，不拆多余主题
  const totalEligibleCost = eligibleSlices.reduce(
    (sum, s) => sum + s.charCount + s.path.length + 24,
    0,
  );
  if (totalEligibleCost <= maxCodeChars && eligibleSlices.length <= maxFilesPerTheme) {
    const sorted = [...eligibleSlices].sort((a, b) => compareText(a.path, b.path));
    const primaryCategory: PrFileCategory = sorted.some((s) => s.category === "core")
      ? "core"
      : sorted.some((s) => s.category === "test")
        ? "test"
        : "docs_config";
    const estimatedChars = promptOverhead + totalEligibleCost;
    const theme: PlannedTheme = {
      id: "theme-1",
      title: summarizeThemeTitle(sorted, primaryCategory),
      category: primaryCategory,
      paths: sorted.map((s) => s.path),
      contextPaths: [],
      estimatedChars,
      slices: sorted,
    };
    return {
      tier,
      planFingerprint: computePlanFingerprint(tier, [theme], sortedUncovered),
      themes: [theme],
      uncovered: sortedUncovered,
      totalEstimatedChars: estimatedChars,
    };
  }

  const coreSlices = eligibleSlices.filter((s) => s.category === "core");
  const testSlices = eligibleSlices.filter((s) => s.category === "test");
  const docsSlices = eligibleSlices.filter((s) => s.category === "docs_config");

  const themeGroups: Array<{ category: PrFileCategory; slices: ProjectedFileSlice[] }> = [];

  if (coreSlices.length > 0) {
    const uf = new UnionFind(coreSlices.length);
    const byModule = new Map<string, number>();
    const byStem = new Map<string, number>();

    for (let i = 0; i < coreSlices.length; i++) {
      const slice = coreSlices[i];
      if (!slice) continue;
      const existingMod = byModule.get(slice.moduleKey);
      if (existingMod !== undefined) uf.union(existingMod, i);
      else byModule.set(slice.moduleKey, i);
      byStem.set(stemWithoutExtension(slice.path), i);
    }

    for (let i = 0; i < coreSlices.length; i++) {
      const slice = coreSlices[i];
      if (!slice) continue;
      const imports = importsByPath.get(slice.path) ?? [];
      for (const targetStem of imports) {
        const targetIdx = byStem.get(targetStem);
        if (targetIdx !== undefined) uf.union(i, targetIdx);
      }
    }

    const componentsMap = new Map<number, ProjectedFileSlice[]>();
    for (let i = 0; i < coreSlices.length; i++) {
      const slice = coreSlices[i];
      if (!slice) continue;
      const root = uf.find(i);
      const list = componentsMap.get(root);
      if (list) list.push(slice);
      else componentsMap.set(root, [slice]);
    }

    const components = [...componentsMap.values()]
      .map((list) => list.sort((a, b) => compareText(a.path, b.path)))
      .sort(
        (a, b) =>
          compareText(a[0]?.moduleKey ?? "", b[0]?.moduleKey ?? "") ||
          compareText(a[0]?.path ?? "", b[0]?.path ?? ""),
      );

    const bucketCost = (list: readonly ProjectedFileSlice[]): number =>
      list.reduce((sum, s) => sum + s.charCount + s.path.length + 24, 0);

    const normalizedCoreBuckets: ProjectedFileSlice[][] = [];
    for (const comp of components) {
      const compCost = bucketCost(comp);
      if (compCost <= maxCodeChars && comp.length <= maxFilesPerTheme) {
        const prev = normalizedCoreBuckets[normalizedCoreBuckets.length - 1];
        const prevCost = prev ? bucketCost(prev) : 0;
        const prevFirst = prev?.[0];
        const compFirst = comp[0];
        const sameTopPkg =
          prevFirst !== undefined &&
          compFirst !== undefined &&
          topPackagePrefix(prevFirst.moduleKey) === topPackagePrefix(compFirst.moduleKey);
        if (
          prev &&
          sameTopPkg &&
          prevCost + compCost <= maxCodeChars &&
          prev.length + comp.length <= maxFilesPerTheme
        ) {
          prev.push(...comp);
        } else {
          normalizedCoreBuckets.push([...comp]);
        }
      } else {
        const localityOrdered = orderByImportLocality(comp, importsByPath);
        normalizedCoreBuckets.push(
          ...splitGroupByBudget(localityOrdered, maxCodeChars, maxFilesPerTheme),
        );
      }
    }

    for (const bucket of normalizedCoreBuckets) {
      themeGroups.push({ category: "core", slices: bucket });
    }
  }

  const leftoverTests: ProjectedFileSlice[] = [];
  if (testSlices.length > 0) {
    const coreThemeByStem = new Map<string, number>();
    for (let t = 0; t < themeGroups.length; t++) {
      const group = themeGroups[t];
      if (!group) continue;
      for (const slice of group.slices) {
        coreThemeByStem.set(stemWithoutExtension(slice.path), t);
      }
    }

    for (const testSlice of testSlices) {
      const imports = importsByPath.get(testSlice.path) ?? [];
      let targetThemeIdx: number | undefined;
      for (const imp of imports) {
        const hit = coreThemeByStem.get(imp);
        if (hit !== undefined) {
          targetThemeIdx = hit;
          break;
        }
      }

      const target = targetThemeIdx !== undefined ? themeGroups[targetThemeIdx] : undefined;
      if (target) {
        const targetCost = target.slices.reduce(
          (sum, s) => sum + s.charCount + s.path.length + 24,
          0,
        );
        const addCost = testSlice.charCount + testSlice.path.length + 24;
        if (targetCost + addCost <= maxCodeChars && target.slices.length + 1 <= maxFilesPerTheme) {
          target.slices.push(testSlice);
          continue;
        }
      }
      leftoverTests.push(testSlice);
    }
  }

  const nonCoreRemaining = [...leftoverTests, ...docsSlices].sort((a, b) =>
    compareText(a.path, b.path),
  );
  if (nonCoreRemaining.length > 0) {
    for (const bucket of splitGroupByBudget(nonCoreRemaining, maxCodeChars, maxFilesPerTheme)) {
      const cat: PrFileCategory = bucket.some((s) => s.category === "test")
        ? "test"
        : "docs_config";
      themeGroups.push({ category: cat, slices: bucket });
    }
  }

  const themes: PlannedTheme[] = themeGroups.map((group, idx) => {
    const sortedSlices = [...group.slices].sort((a, b) => compareText(a.path, b.path));
    const codeCost = sortedSlices.reduce((sum, s) => sum + s.charCount + s.path.length + 24, 0);
    const hasMixedTestAndDocs =
      group.category !== "core" &&
      sortedSlices.some((s) => s.category === "test") &&
      sortedSlices.some((s) => s.category === "docs_config");
    return {
      id: `theme-${idx + 1}`,
      title: hasMixedTestAndDocs
        ? `测试与文档配置（${sortedSlices.length} 个文件）`
        : summarizeThemeTitle(sortedSlices, group.category),
      category: group.category,
      paths: sortedSlices.map((s) => s.path),
      contextPaths: [],
      estimatedChars: promptOverhead + codeCost,
      slices: sortedSlices,
    };
  });

  return {
    tier,
    planFingerprint: computePlanFingerprint(tier, themes, sortedUncovered),
    themes,
    uncovered: sortedUncovered,
    totalEstimatedChars: themes.reduce((sum, t) => sum + t.estimatedChars, 0),
  };
}
