import type { PrChangedFile, PrFileContent } from "../types.js";

/** 实际展示给模型的连续可见行区间（1-based，闭区间） */
export interface VisibleLineRange {
  readonly start: number;
  readonly end: number;
}

/** 单个变更文件投影给模型后的文本与真实可见行范围（单一事实源） */
export interface ProjectedFileSlice {
  readonly path: string;
  readonly status: PrChangedFile["status"];
  readonly category: PrChangedFile["category"];
  readonly moduleKey: string;
  readonly renderedText: string;
  readonly charCount: number;
  readonly visibleRanges: {
    readonly old: readonly VisibleLineRange[];
    readonly new: readonly VisibleLineRange[];
  };
}

/** 修改文件默认按紧凑 Unified Diff（上下 5 行上下文）投影，模拟人类看 GitHub Diff，避免把整文件无关代码塞给模型 */
const HUNK_CONTEXT_LINES = 5;
/** 删除文件最多展示前 40 行摘要，避免删除大段旧代码白白占用上下文 */
const DELETED_PREVIEW_MAX_LINES = 40;
/** 超过该乘积时不做 O(N*M) LCS，避免大文件重构卡顿 */
const MAX_LCS_CELLS = 400_000;

type DiffOp =
  | {
      readonly kind: "equal";
      readonly oldLine: number;
      readonly newLine: number;
      readonly text: string;
    }
  | { readonly kind: "delete"; readonly oldLine: number; readonly text: string }
  | { readonly kind: "insert"; readonly newLine: number; readonly text: string };

function splitFileLines(content: PrFileContent): string[] {
  if (content.lineCount === 0 || content.text.length === 0) return [];
  const normalized = content.text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function mergeRanges(lineNumbers: readonly number[]): VisibleLineRange[] {
  const sorted = [...new Set(lineNumbers)].sort((a, b) => a - b);
  const first = sorted[0];
  if (first === undefined) return [];
  const ranges: VisibleLineRange[] = [];
  let start = first;
  let end = first;
  for (let i = 1; i < sorted.length; i++) {
    const n = sorted[i];
    if (n === undefined) continue;
    if (n === end + 1) {
      end = n;
    } else {
      ranges.push({ start, end });
      start = n;
      end = n;
    }
  }
  ranges.push({ start, end });
  return ranges;
}

function computeDiffOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] | null {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const m = midOld.length;
  const n = midNew.length;

  if (m * n > MAX_LCS_CELLS) return null;

  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const oldText = midOld[i];
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j--) {
      if (oldText === midNew[j]) {
        dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRow + j] ?? 0;
        const right = dp[row + j + 1] ?? 0;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    const text = oldLines[i] ?? "";
    ops.push({ kind: "equal", oldLine: i + 1, newLine: i + 1, text });
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const oldText = midOld[i] ?? "";
    const newText = midNew[j] ?? "";
    if (oldText === newText) {
      ops.push({
        kind: "equal",
        oldLine: prefix + i + 1,
        newLine: prefix + j + 1,
        text: oldText,
      });
      i++;
      j++;
    } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + (j + 1)] ?? 0)) {
      ops.push({ kind: "delete", oldLine: prefix + i + 1, text: oldText });
      i++;
    } else {
      ops.push({ kind: "insert", newLine: prefix + j + 1, text: newText });
      j++;
    }
  }
  while (i < m) {
    ops.push({ kind: "delete", oldLine: prefix + i + 1, text: midOld[i] ?? "" });
    i++;
  }
  while (j < n) {
    ops.push({ kind: "insert", newLine: prefix + j + 1, text: midNew[j] ?? "" });
    j++;
  }

  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let k = 0; k < suffix; k++) {
    ops.push({
      kind: "equal",
      oldLine: oldSuffixStart + k + 1,
      newLine: newSuffixStart + k + 1,
      text: oldLines[oldSuffixStart + k] ?? "",
    });
  }
  return ops;
}

function renderNumberedBlock(prefix: "N" | "O", lines: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(`${prefix}${i + 1}: ${lines[i] ?? ""}`);
  }
  return out;
}

/**
 * 将单个固定版本变更文件投影为带明确行号的审查片段，并同步记录精确的可见行范围。
 * 约定：
 * - 行号前缀 `N<行号>:` 表示 new 侧（PR head）；`O<行号>:` 表示 old 侧（merge-base）。
 * - 新增/删除文件直接展示完整侧；中小修改文件展示完整 new 侧 + 变更差异；大修改文件展示带 ±25 行上下文的变更片段。
 */
export function projectChangedFile(file: PrChangedFile): ProjectedFileSlice {
  const oldLines = file.oldFile ? splitFileLines(file.oldFile) : [];
  const newLines = file.newFile ? splitFileLines(file.newFile) : [];
  const visibleOld: number[] = [];
  const visibleNew: number[] = [];
  const sections: string[] = [
    `### FILE: ${file.path} (${file.status}, category=${file.category}, module=${file.moduleKey})`,
  ];

  if (file.status === "added") {
    sections.push("[new 侧新增文件]");
    sections.push(...renderNumberedBlock("N", newLines));
    for (let i = 1; i <= newLines.length; i++) visibleNew.push(i);
  } else if (file.status === "deleted") {
    const previewCount = Math.min(oldLines.length, DELETED_PREVIEW_MAX_LINES);
    sections.push(
      oldLines.length > DELETED_PREVIEW_MAX_LINES
        ? `[old 侧已删除文件：共 ${oldLines.length} 行，仅展示前 ${previewCount} 行摘要]`
        : "[old 侧已删除文件]",
    );
    for (let i = 0; i < previewCount; i++) {
      sections.push(`O${i + 1}: ${oldLines[i] ?? ""}`);
      visibleOld.push(i + 1);
    }
  } else {
    const ops = computeDiffOps(oldLines, newLines);

    if (ops === null) {
      // LCS 超过单元上限时同时附完整双侧，由主题字符上限决定是否可审或诚实归入 uncovered，绝不静默丢弃旧侧证据
      sections.push("[new 侧完整内容]");
      sections.push(...renderNumberedBlock("N", newLines));
      for (let i = 1; i <= newLines.length; i++) visibleNew.push(i);
      if (oldLines.length > 0) {
        sections.push("[old 侧完整内容]");
        sections.push(...renderNumberedBlock("O", oldLines));
        for (let i = 1; i <= oldLines.length; i++) visibleOld.push(i);
      }
    } else {
      const changedIdx: number[] = [];
      for (let idx = 0; idx < ops.length; idx++) {
        const op = ops[idx];
        if (op && op.kind !== "equal") changedIdx.push(idx);
      }

      if (changedIdx.length === 0) {
        const oldEndsWithNl = file.oldFile?.text.endsWith("\n") ?? false;
        const newEndsWithNl = file.newFile?.text.endsWith("\n") ?? false;
        if (oldEndsWithNl !== newEndsWithNl) {
          const tailStart = Math.max(0, newLines.length - 10);
          sections.push(
            `[仅文件末尾换行符变化：old=${oldEndsWithNl ? "含换行" : "无换行"} → new=${newEndsWithNl ? "含换行" : "无换行"}，展示末尾 ${newLines.length - tailStart} 行]`,
          );
          for (let i = tailStart; i < newLines.length; i++) {
            sections.push(`  N${i + 1} (O${i + 1}): ${newLines[i] ?? ""}`);
            visibleNew.push(i + 1);
            visibleOld.push(i + 1);
          }
        } else {
          const headCount = Math.min(10, newLines.length);
          sections.push("[仅文件元信息/权限变化，展示 new 侧前 10 行]");
          for (let i = 0; i < headCount; i++) {
            sections.push(`N${i + 1}: ${newLines[i] ?? ""}`);
            visibleNew.push(i + 1);
          }
        }
      } else {
        const windows: Array<{ start: number; end: number }> = [];
        for (const idx of changedIdx) {
          const wStart = Math.max(0, idx - HUNK_CONTEXT_LINES);
          const wEnd = Math.min(ops.length - 1, idx + HUNK_CONTEXT_LINES);
          const last = windows[windows.length - 1];
          if (last && wStart <= last.end + 1) {
            last.end = Math.max(last.end, wEnd);
          } else {
            windows.push({ start: wStart, end: wEnd });
          }
        }

        sections.push(
          `[Diff 视图：new 侧共 ${newLines.length} 行，以下展示 ${windows.length} 处变更及上下 ${HUNK_CONTEXT_LINES} 行上下文]`,
        );
        for (let w = 0; w < windows.length; w++) {
          const win = windows[w];
          if (!win) continue;
          sections.push(`--- Hunk ${w + 1}/${windows.length} ---`);
          for (let idx = win.start; idx <= win.end; idx++) {
            const op = ops[idx];
            if (!op) continue;
            if (op.kind === "equal") {
              sections.push(`  N${op.newLine} (O${op.oldLine}): ${op.text}`);
              visibleNew.push(op.newLine);
              visibleOld.push(op.oldLine);
            } else if (op.kind === "delete") {
              sections.push(`- O${op.oldLine}: ${op.text}`);
              visibleOld.push(op.oldLine);
            } else {
              sections.push(`+ N${op.newLine}: ${op.text}`);
              visibleNew.push(op.newLine);
            }
          }
        }
      }
    }
  }

  const renderedText = sections.join("\n");
  return {
    path: file.path,
    status: file.status,
    category: file.category,
    moduleKey: file.moduleKey,
    renderedText,
    charCount: renderedText.length,
    visibleRanges: {
      old: mergeRanges(visibleOld),
      new: mergeRanges(visibleNew),
    },
  };
}

/**
 * 从固定快照中按真实行号截取原文引用（供报告「查看原始依据」展示，绝不采用模型转述）。
 */
export function extractGroundTruthQuote(
  file: PrChangedFile,
  side: "old" | "new",
  startLine: number,
  endLine: number,
  maxLines = 20,
): string | undefined {
  const content = side === "new" ? file.newFile : file.oldFile;
  if (!content) return undefined;
  const lines = splitFileLines(content);
  if (startLine < 1 || endLine < startLine || endLine > lines.length) return undefined;

  const prefix = side === "new" ? "N" : "O";
  const clampedEnd = Math.min(endLine, startLine + maxLines - 1);
  const snippet: string[] = [];
  for (let line = startLine; line <= clampedEnd; line++) {
    snippet.push(`${prefix}${line}: ${lines[line - 1] ?? ""}`);
  }
  if (clampedEnd < endLine) {
    snippet.push(`…（已截断，共 ${endLine - startLine + 1} 行，完整范围 ${startLine}-${endLine}）`);
  }
  return snippet.join("\n");
}
