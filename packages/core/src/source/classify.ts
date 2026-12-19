import type { PrFileCategory } from "../types.js";

const TEST_PATH_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec|e2e)\.[a-z0-9]+$/i;

const DOCS_CONFIG_PATH_PATTERN =
  /(?:^|\/)(?:\.github|docs|openspec|examples)(?:\/|$)|(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTRIBUTING|SECURITY|Makefile|Dockerfile|biome\.json|tsconfig(?:\.[^/]+)?\.json|package\.json|bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bunfig\.toml)$/i;

const DOCS_CONFIG_EXT_PATTERN =
  /\.(?:md|mdx|txt|rst|json|ya?ml|toml|ini|lock|svg|png|jpg|jpeg|gif|webp|ico|css\.map|js\.map)$/i;

const GENERATED_SNAPSHOT_PATTERN =
  /(?:^|\/)migrations\/(?:.+\/)?meta\/.*\.json$|(?:^|\/)(?:bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(?:snap|css\.map|js\.map)$/i;

const PROSE_DOC_PATTERN = /(?:^|\/)(?:openspec|docs)(?:\/|$)|\.(?:md|mdx|txt|rst)$/i;

/**
 * 识别机器生成的快照/锁文件或纯文本规划文档：
 * 这类文件默认不送入昂贵的深度代码审查模型，但会诚实写入 uncovered 清单与原因，绝不静默伪造全覆盖。
 */
export function getDefaultSkipReason(path: string): string | undefined {
  if (GENERATED_SNAPSHOT_PATTERN.test(path)) {
    return "机器生成的快照或锁文件，默认免深度代码审查";
  }
  if (PROSE_DOC_PATTERN.test(path)) {
    return "文档或规格说明文件，默认免深度代码审查";
  }
  return undefined;
}

/**
 * 零模型文件分类：几毫秒内确定性地把变更文件分为「核心代码 / 测试 / 文档配置」。
 */
export function classifyPrFile(path: string): PrFileCategory {
  if (TEST_PATH_PATTERN.test(path)) return "test";
  if (DOCS_CONFIG_PATH_PATTERN.test(path) || DOCS_CONFIG_EXT_PATTERN.test(path)) {
    return "docs_config";
  }
  return "core";
}

/**
 * 提取稳定的模块归组键，让同模块文件天然聚到一组。
 * 例：packages/engine/src/query/cache.ts -> packages/engine/query
 */
export function extractModuleKey(path: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 1) return "根目录";

  if ((parts[0] === "packages" || parts[0] === "apps") && parts.length >= 2) {
    const pkg = `${parts[0]}/${parts[1]}`;
    const srcIdx = parts.indexOf("src");
    if (srcIdx >= 0 && parts.length > srcIdx + 2) {
      const sub = parts[srcIdx + 1];
      if (sub === "modules" && parts.length > srcIdx + 3) {
        return `${pkg}/${parts[srcIdx + 2]}`;
      }
      return `${pkg}/${sub}`;
    }
    return pkg;
  }

  if (parts[0] === "src" && parts.length >= 3) {
    return `src/${parts[1]}`;
  }
  return parts.slice(0, Math.min(2, parts.length - 1)).join("/");
}

/** 生成不依赖大模型的模块主题名称 */
export function formatModuleTitle(moduleKey: string, category: PrFileCategory): string {
  if (category === "test") return `${moduleKey}（测试）`;
  if (category === "docs_config") return `${moduleKey}（文档与配置）`;
  return moduleKey;
}

/** 去掉代码扩展名与 .test/.spec 后缀，便于相对导入匹配到兄弟源文件 */
export function stemWithoutExtension(path: string): string {
  return path.replace(/(?:\.(?:test|spec))?\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/i, "");
}

/**
 * 轻量扫描静态相对导入（ES import/export from & require），
 * 让存在直接调用关系的同 PR 文件在后续阶段聚在同一审查主题里。
 */
export function extractRelativeImports(filePath: string, text: string): string[] {
  const dirParts = filePath.split("/").slice(0, -1);
  const targets = new Set<string>();
  const pattern =
    /(?:from|import)\s*["'](\.[^"'\r\n]+)["']|require\(\s*["'](\.[^"'\r\n]+)["']\s*\)/g;

  for (const match of text.matchAll(pattern)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const cleaned = raw.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i, "");
    const resolved = [...dirParts];
    let escapedRoot = false;
    for (const seg of cleaned.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (resolved.length === 0) {
          escapedRoot = true;
          break;
        }
        resolved.pop();
      } else {
        resolved.push(seg);
      }
    }
    if (!escapedRoot && resolved.length > 0) {
      targets.add(resolved.join("/"));
    }
  }
  return [...targets].sort();
}

/** 准确统计代码行数（末尾的单个换行符不额外算作一行，与编辑器和校验器一致） */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  if (trimmed.length === 0) return 1;
  return trimmed.split(/\r?\n/).length;
}
