import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * 包依赖方向白名单（唯一权威来源）。
 * 规则：apps/workspace -> packages/core，禁止反向依赖或跨包相对路径偷引。
 */
const ALLOWED_WORKSPACE_DEPS: Record<string, readonly string[]> = {
  "@judge/core": [],
  "@judge/workspace": ["@judge/core"],
};

interface WorkspacePkg {
  readonly name: string;
  readonly dir: string;
  readonly declaredDeps: ReadonlySet<string>;
}

const repoRoot = resolve(import.meta.dir, "..");
const errors: string[] = [];

function listPackages(): WorkspacePkg[] {
  const result: WorkspacePkg[] = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir)) {
      const dir = join(groupDir, entry);
      const manifestPath = join(dir, "package.json");
      if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) continue;
      const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        name: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
      ]);
      result.push({ name: pkg.name, dir, declaredDeps: allDeps });
    }
  }
  return result;
}

function collectSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) files.push(...collectSourceFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry)) files.push(full);
  }
  return files;
}

const IMPORT_PATTERN =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

const packages = listPackages();
const workspaceNames = new Set(packages.map((p) => p.name));

for (const pkg of packages) {
  const allowed = ALLOWED_WORKSPACE_DEPS[pkg.name];
  if (!allowed) {
    errors.push(`未在 ALLOWED_WORKSPACE_DEPS 中登记的工作区包：${pkg.name}`);
    continue;
  }

  // 1. 检查 package.json 中声明的 workspace 依赖是否符合单向白名单
  for (const dep of pkg.declaredDeps) {
    if (workspaceNames.has(dep) && !allowed.includes(dep)) {
      errors.push(`${pkg.name} 的 package.json 不允许依赖 ${dep}`);
    }
  }

  // 2. 检查源码与测试里的每一条 import
  for (const file of collectSourceFiles(pkg.dir)) {
    const content = readFileSync(file, "utf8");
    const relFile = relative(repoRoot, file).replaceAll("\\", "/");
    for (const match of content.matchAll(IMPORT_PATTERN)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;

      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        const relToPkg = relative(pkg.dir, target);
        if (relToPkg.startsWith("..")) {
          errors.push(`${relFile} 禁止使用相对路径越界引用包外文件：${spec}`);
        }
        continue;
      }

      for (const wsName of workspaceNames) {
        if (spec === wsName || spec.startsWith(`${wsName}/`)) {
          if (wsName === pkg.name) {
            errors.push(`${relFile} 禁止通过包名自引用自身：${spec}`);
          } else if (!pkg.declaredDeps.has(wsName)) {
            errors.push(`${relFile} 引用了未在 package.json 声明的工作区包：${spec}`);
          } else if (!allowed.includes(wsName)) {
            errors.push(`${relFile} 违反单向依赖方向：${pkg.name} 不允许引用 ${wsName}`);
          }
        }
      }
    }
  }
}

if (errors.length > 0) {
  console.error("包边界检查失败：");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`包边界检查通过（已核对 ${packages.length} 个工作区包）。`);
