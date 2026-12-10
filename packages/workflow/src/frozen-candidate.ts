import type { Stats } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { identityOf } from "@lorelum/judge-protocol";
import type { WorkflowCandidateFile } from "./evidence-view.js";
import { ExecutionFailure } from "./execution-failure.js";
import { safePath } from "./execution-paths.js";
import { fileEntry, type TreeEntry, writePrivateTree } from "./private-tree.js";
import {
  readSafeDirectoryMode,
  readSafeSource,
  type SafeSourceRoot,
  safeSourceRoot,
  verifySafeSourceRoot,
} from "./safe-source.js";
import type { CandidateDirectory } from "./workspace.js";

export interface FrozenCandidate {
  readonly root: string;
  readonly identity: string;
  readonly directories: readonly CandidateDirectory[];
  readonly files: readonly {
    readonly path: string;
    readonly identity: string;
    readonly mode: number;
  }[];
}
export interface IndependentCandidate extends FrozenCandidate {
  readonly disclosureFiles: readonly WorkflowCandidateFile[];
  readonly disclosureError: string | null;
  remove(): Promise<void>;
}

export interface CandidateComparison {
  diff: string;
  changes: string[];
  deleted: string[];
}

interface DiagnosticBudget {
  readonly signal: AbortSignal;
  remainingBytes: number;
  remainingEntries: number;
}

function consumeDiagnosticBytes(budget: DiagnosticBudget | undefined, count: number): void {
  if (!budget) return;
  budget.signal.throwIfAborted();
  if (!Number.isSafeInteger(count) || count < 0 || count > budget.remainingBytes)
    throw new Error("Diagnostic byte limit exceeded");
  budget.remainingBytes -= count;
}

async function boundedSourceRead(
  root: string,
  path: string,
  pinned: SafeSourceRoot,
  budget?: DiagnosticBudget,
) {
  budget?.signal.throwIfAborted();
  const result = await readSafeSource(root, path, pinned, budget?.signal, budget?.remainingBytes);
  consumeDiagnosticBytes(budget, result?.data.byteLength ?? 0);
  return result;
}

function entryChanged(before: Stats, after: Stats): boolean {
  return (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mode !== after.mode ||
    before.nlink !== after.nlink ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  );
}

/** Visit each stopped-tree entry once, while its checked bytes are available. */
async function walkStoppedTree(
  root: string,
  guard: () => void,
  visitEntry: (entry: TreeEntry) => void | Promise<void>,
  diagnostic?: DiagnosticBudget,
): Promise<void> {
  guard();
  if ((await realpath(root)) !== root) throw new Error("Candidate root is not canonical");
  const rootStat = await lstat(root);
  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink() ||
    (rootStat.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && rootStat.uid !== process.getuid())
  ) {
    throw new Error("Candidate root is not a private owned directory");
  }
  const pinned = await safeSourceRoot(root, diagnostic?.signal);
  try {
    const visit = async (directory: string, prefix: string): Promise<void> => {
      const entries: string[] = [];
      const dir = await opendir(directory);
      for await (const entry of dir) {
        guard();
        if (diagnostic && --diagnostic.remainingEntries < 0)
          throw new Error("Diagnostic entry limit exceeded");
        consumeDiagnosticBytes(diagnostic, Buffer.byteLength(entry.name, "utf8"));
        entries.push(entry.name);
      }
      entries.sort();
      for (const name of entries) {
        guard();
        const path = prefix ? `${prefix}/${name}` : name;
        if (!safePath(path)) throw new Error("Unsupported candidate path");
        const source = join(directory, name);
        const entry = await lstat(source);
        if (diagnostic && entry.isFile() && entry.size > diagnostic.remainingBytes)
          throw new Error("Diagnostic byte limit exceeded");
        if (entry.isSymbolicLink() || entry.dev !== rootStat.dev)
          throw new Error(`Unsupported candidate entry: ${path}`);
        if (entry.isDirectory()) {
          const mode = entry.mode & 0o7777;
          if ((await readSafeDirectoryMode(root, path, pinned, diagnostic?.signal)) !== mode)
            throw new ExecutionFailure(
              "precondition_changed",
              `Candidate directory changed: ${path}`,
            );
          await visitEntry({ kind: "directory", path, mode });
          await visit(source, path);
          const after = await lstat(source);
          if (entryChanged(entry, after))
            throw new ExecutionFailure(
              "precondition_changed",
              `Candidate directory changed: ${path}`,
            );
        } else if (entry.isFile() && entry.nlink === 1) {
          const content = await boundedSourceRead(root, path, pinned, diagnostic);
          if (!content || content.mode !== (entry.mode & 0o777))
            throw new ExecutionFailure(
              "precondition_changed",
              `Candidate changed while reporting: ${path}`,
            );
          const after = await lstat(source);
          if (entryChanged(entry, after))
            throw new ExecutionFailure(
              "precondition_changed",
              `Candidate changed while reporting: ${path}`,
            );
          guard();
          await visitEntry(fileEntry(path, content));
        } else throw new Error(`Unsupported candidate entry: ${path}`);
      }
    };
    await visit(root, "");
    guard();
    if (entryChanged(rootStat, await lstat(root)))
      throw new ExecutionFailure("precondition_changed", "Candidate root changed");
    await verifySafeSourceRoot(root, pinned, diagnostic?.signal);
  } finally {
    await pinned.close();
  }
}

function diffSection(
  path: string,
  before: TreeEntry | undefined,
  after: TreeEntry | undefined,
  budget?: DiagnosticBudget,
): string | undefined {
  const oldFile = before?.kind === "file" ? before : undefined;
  const newFile = after?.kind === "file" ? after : undefined;
  if (oldFile) consumeDiagnosticBytes(budget, oldFile.data.byteLength);
  const sameContent = oldFile?.identity === newFile?.identity;
  if (before?.kind === after?.kind && before?.mode === after?.mode && sameContent) return;
  const title = `--- ${JSON.stringify(path)}\n+++ ${JSON.stringify(path)}\nold type ${before?.kind ?? "absent"}\nnew type ${after?.kind ?? "absent"}\nold mode ${before ? before.mode.toString(8).padStart(3, "0") : "absent"}\nnew mode ${after ? after.mode.toString(8).padStart(3, "0") : "absent"}`;
  let section = title;
  if (!sameContent) {
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const oldText = oldFile ? decoder.decode(oldFile.data) : "";
      const newText = newFile ? decoder.decode(newFile.data) : "";
      if (oldText.includes("\0") || newText.includes("\0")) throw new Error("binary");
      section = `${title}\n${oldText.replace(/^/gm, "-")}\n${newText.replace(/^/gm, "+")}`;
    } catch {
      section = `${title}\nBinary content changed`;
    }
  }
  consumeDiagnosticBytes(budget, Buffer.byteLength(section, "utf8") + 1);
  return section;
}

async function diffStoppedTree(
  root: string,
  baseline: ReadonlyMap<string, TreeEntry>,
  guard: () => void,
  budget?: DiagnosticBudget,
  expected?: FrozenCandidate,
): Promise<CandidateComparison> {
  if (budget && baseline.size > budget.remainingEntries)
    throw new Error("Diagnostic entry limit exceeded");
  const unseen = new Set(baseline.keys());
  const sections = new Map<string, string>();
  const deleted: string[] = [];
  const changes: string[] = [];
  const files = new Map(expected?.files.map((file) => [file.path, file]));
  const directories = new Map(expected?.directories.map((dir) => [dir.path, dir.mode]));
  await walkStoppedTree(
    root,
    guard,
    (entry) => {
      const path = entry.path;
      if (expected) {
        if (entry.kind === "file") {
          const file = files.get(path);
          if (file?.identity !== entry.identity || file.mode !== entry.mode)
            throw new ExecutionFailure("precondition_changed", `Frozen candidate changed: ${path}`);
          files.delete(path);
        } else {
          if (directories.get(path) !== entry.mode)
            throw new ExecutionFailure("precondition_changed", `Frozen candidate changed: ${path}`);
          directories.delete(path);
        }
      }
      unseen.delete(path);
      const section = diffSection(path, baseline.get(path), entry, budget);
      if (section !== undefined) {
        sections.set(path, section);
        changes.push(path);
      }
    },
    budget,
  );
  if (files.size || directories.size)
    throw new ExecutionFailure("precondition_changed", "Frozen candidate changed");
  for (const path of unseen) {
    guard();
    if (budget && --budget.remainingEntries < 0) throw new Error("Diagnostic entry limit exceeded");
    const section = diffSection(path, baseline.get(path), undefined, budget);
    if (section !== undefined) {
      sections.set(path, section);
      deleted.push(path);
    }
  }
  const diff = [...sections.keys()]
    .sort()
    .map((path) => sections.get(path))
    .join("\n");
  return { diff, changes: changes.sort(), deleted: deleted.sort() };
}

/** Compare against the identified check copy, including changes made since freezing. */
export function compareCandidate(
  baseline: ReadonlyMap<string, TreeEntry>,
  candidate: FrozenCandidate,
  guard = () => {},
): Promise<CandidateComparison> {
  return diffStoppedTree(candidate.root, baseline, guard, undefined, candidate);
}

/** Bounded, local-only reporting after the task has stopped. */
export async function collectFailureDiff(
  root: string,
  baseline: ReadonlyMap<string, TreeEntry>,
  limits: { readonly timeMs?: number; readonly bytes?: number; readonly entries?: number } = {},
): Promise<string> {
  const timeMs = limits.timeMs ?? 2000;
  const bytes = limits.bytes ?? 4 * 1024 * 1024;
  const entries = limits.entries ?? 4096;
  if (
    !Number.isSafeInteger(timeMs) ||
    timeMs < 0 ||
    timeMs > 2000 ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    bytes > 4 * 1024 * 1024 ||
    !Number.isSafeInteger(entries) ||
    entries < 0 ||
    entries > 4096
  )
    throw new Error("Invalid diagnostic limits");
  if (timeMs === 0) throw new Error("Diagnostic time limit exceeded");
  const controller = new AbortController();
  const budget: DiagnosticBudget = {
    signal: controller.signal,
    remainingBytes: bytes,
    remainingEntries: entries,
  };
  const { promise: deadline, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    reject(new Error("Diagnostic time limit exceeded"));
  }, timeMs);
  try {
    const work = diffStoppedTree(root, baseline, () => controller.signal.throwIfAborted(), budget);
    return (await Promise.race([work, deadline])).diff;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Copy and identify a stopped implementer's private tree, rejecting unsupported entries. */
export async function freezeCandidate(
  root: string,
  guard: () => void,
  disclosurePaths?: ReadonlySet<string>,
): Promise<IndependentCandidate> {
  const copy = await writePrivateTree(root, "lorelum-runner-", guard, async (write) => {
    const files: { path: string; identity: string; mode: number }[] = [];
    const directories: CandidateDirectory[] = [];
    const disclosureFiles: WorkflowCandidateFile[] = [];
    let disclosureError: string | null = null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    await walkStoppedTree(root, guard, async (entry) => {
      await write(entry);
      if (entry.kind === "file") {
        files.push({ path: entry.path, identity: entry.identity, mode: entry.mode });
        if (disclosureError === null && disclosurePaths?.has(entry.path)) {
          try {
            disclosureFiles.push({
              path: entry.path,
              identity: entry.identity,
              content: decoder.decode(entry.data),
            });
          } catch {
            disclosureError = `Invalid UTF-8 in selected file: ${entry.path}`;
            disclosureFiles.length = 0;
          }
        }
      } else {
        directories.push({ path: entry.path, mode: entry.mode });
      }
    });
    const identity = identityOf("workflow-frozen-candidate/v2", { directories, files });
    if (!identity.ok) throw new Error("Cannot identify stopped candidate");
    return { identity: identity.identity, directories, files, disclosureFiles, disclosureError };
  });
  return { ...copy.value, root: copy.root, remove: copy.remove };
}
