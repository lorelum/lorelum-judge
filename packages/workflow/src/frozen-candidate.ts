import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityOf } from "@lorelum/judge-protocol";
import {
  readSafeDirectoryMode,
  readSafeSource,
  type SafeSourceRoot,
  safeSourceRoot,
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
  remove(): Promise<void>;
}
export type BaselineEntry =
  | { readonly data: Uint8Array; readonly mode: number }
  | { readonly mode: number };

export interface DiagnosticBudget {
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
  if (budget && budget.remainingBytes < 32) throw new Error("Diagnostic byte limit exceeded");
  const result = await readSafeSource(
    root,
    path,
    pinned,
    budget?.signal,
    budget ? budget.remainingBytes - 32 : undefined,
  );
  if (budget) consumeDiagnosticBytes(budget, (result?.data.byteLength ?? 0) + 32);
  return result;
}

/** Compare file bytes and entry modes in one pass for both the diff and path counts. */
export async function compareCandidate(
  baseline: ReadonlyMap<string, BaselineEntry>,
  candidate: FrozenCandidate,
  guard?: () => void,
  diagnostic?: DiagnosticBudget,
): Promise<{ diff: string; changes: string[]; deleted: string[] }> {
  guard?.();
  const pinned = await safeSourceRoot(candidate.root, diagnostic?.signal);
  try {
    if (diagnostic) {
      const count = baseline.size + candidate.files.length + candidate.directories.length;
      if (count > diagnostic.remainingEntries) throw new Error("Diagnostic entry limit exceeded");
      diagnostic.remainingEntries -= count;
    }
    const files = new Map(candidate.files.map((file) => [file.path, file]));
    const directories = new Map(candidate.directories.map((dir) => [dir.path, dir]));
    const paths = [...new Set([...baseline.keys(), ...files.keys(), ...directories.keys()])].sort();
    const changes: string[] = [];
    const deleted: string[] = [];
    const sections: string[] = [];
    for (const path of paths) {
      diagnostic?.signal.throwIfAborted();
      guard?.();
      const before = baseline.get(path);
      const file = files.get(path);
      const directory = directories.get(path);
      if (directory) {
        consumeDiagnosticBytes(diagnostic, 16);
        const mode = await readSafeDirectoryMode(candidate.root, path, pinned, diagnostic?.signal);
        if (mode !== directory.mode) throw new Error(`Frozen candidate changed: ${path}`);
      }
      const content = file
        ? await boundedSourceRead(candidate.root, path, pinned, diagnostic)
        : null;
      const after = content?.data;
      guard?.();
      if (
        file &&
        (!content ||
          content.mode !== file.mode ||
          `sha256:${createHash("sha256").update(content.data).digest("hex")}` !== file.identity)
      )
        throw new Error(`Frozen candidate changed: ${path}`);
      const oldData = before && "data" in before ? before.data : undefined;
      if (oldData) consumeDiagnosticBytes(diagnostic, oldData.byteLength);
      const sameBytes =
        oldData !== undefined && after !== undefined && Buffer.compare(oldData, after) === 0;
      const sameDirectory = !!before && !oldData && !!directory;
      const current = file ?? directory;
      if ((sameBytes || sameDirectory) && before?.mode === current?.mode) continue;
      (current ? changes : deleted).push(path);
      const oldType = !before ? "absent" : oldData ? "file" : "directory";
      const newType = !current ? "absent" : file ? "file" : "directory";
      const title = `--- ${JSON.stringify(path)}\n+++ ${JSON.stringify(path)}\nold type ${oldType}\nnew type ${newType}\nold mode ${before ? before.mode.toString(8).padStart(3, "0") : "absent"}\nnew mode ${current ? current.mode.toString(8).padStart(3, "0") : "absent"}`;
      if (sameBytes || (!oldData && !after)) {
        consumeDiagnosticBytes(diagnostic, Buffer.byteLength(title, "utf8") + 1);
        sections.push(title);
        continue;
      }
      let section: string;
      try {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const oldText = oldData ? decoder.decode(oldData) : "";
        const newText = after ? decoder.decode(after) : "";
        if (oldText.includes("\0") || newText.includes("\0")) throw new Error("binary");
        section = `${title}\n${oldText.replace(/^/gm, "-")}\n${newText.replace(/^/gm, "+")}`;
      } catch {
        section = `${title}\nBinary content changed`;
      }
      consumeDiagnosticBytes(diagnostic, Buffer.byteLength(section, "utf8") + 1);
      sections.push(section);
    }
    return { diff: sections.join("\n"), changes, deleted };
  } finally {
    await pinned.close();
  }
}

/** Inspect a stopped private tree, optionally copying it into an independent private runner. */
async function inspectCandidate(
  root: string,
  guard: () => void,
  diagnostic?: DiagnosticBudget,
  destination?: string,
): Promise<FrozenCandidate> {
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
    const files: { path: string; identity: string; mode: number }[] = [];
    const directories: CandidateDirectory[] = [];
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
        if (name.toLowerCase() === ".git" || name.includes("\\"))
          throw new Error("Unsupported candidate path");
        const path = prefix ? `${prefix}/${name}` : name;
        const source = join(directory, name);
        const entry = await lstat(source);
        if (diagnostic && entry.isFile() && entry.size > diagnostic.remainingBytes)
          throw new Error("Diagnostic byte limit exceeded");
        if (entry.isSymbolicLink() || entry.dev !== rootStat.dev)
          throw new Error(`Unsupported candidate entry: ${path}`);
        if (entry.isDirectory()) {
          const mode = entry.mode & 0o7777;
          consumeDiagnosticBytes(diagnostic, 16);
          if ((await readSafeDirectoryMode(root, path, pinned, diagnostic?.signal)) !== mode)
            throw new Error(`Candidate directory changed: ${path}`);
          directories.push({ path, mode });
          if (destination) await mkdir(join(destination, path), { mode: 0o700 });
          await visit(source, path);
          const after = await lstat(source);
          if (
            after.dev !== entry.dev ||
            after.ino !== entry.ino ||
            after.mode !== entry.mode ||
            after.mtimeMs !== entry.mtimeMs ||
            after.ctimeMs !== entry.ctimeMs
          )
            throw new Error(`Candidate directory changed: ${path}`);
        } else if (entry.isFile() && entry.nlink === 1) {
          const content = await boundedSourceRead(root, path, pinned, diagnostic);
          if (!content || content.mode !== (entry.mode & 0o777))
            throw new Error(`Candidate changed while reporting: ${path}`);
          const data = content.data;
          const after = await lstat(source);
          if (
            !after.isFile() ||
            after.nlink !== 1 ||
            after.dev !== entry.dev ||
            after.ino !== entry.ino ||
            after.size !== entry.size ||
            after.mode !== entry.mode ||
            after.mtimeMs !== entry.mtimeMs ||
            after.ctimeMs !== entry.ctimeMs
          )
            throw new Error(`Candidate changed while reporting: ${path}`);
          guard();
          if (destination) {
            const target = join(destination, path);
            await writeFile(target, data, { flag: "wx", mode: 0o600 });
            await chmod(target, content.mode);
          }
          files.push({
            path,
            identity: `sha256:${createHash("sha256").update(data).digest("hex")}`,
            mode: entry.mode & 0o777,
          });
        } else throw new Error(`Unsupported candidate entry: ${path}`);
      }
    };
    await visit(root, "");
    guard();
    const identity = identityOf("workflow-frozen-candidate/v2", { directories, files });
    if (!identity.ok) throw new Error("Cannot identify stopped candidate");
    return { root: destination ?? root, identity: identity.identity, directories, files };
  } finally {
    await pinned.close();
  }
}

/** Bounded, local-only reporting after the task has stopped. */
export async function collectFailureDiff(
  root: string,
  baseline: ReadonlyMap<string, BaselineEntry>,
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
    const work = (async () => {
      const candidate = await inspectCandidate(
        root,
        () => controller.signal.throwIfAborted(),
        budget,
      );
      return (await compareCandidate(baseline, candidate, undefined, budget)).diff;
    })();
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
/** Finalize modes only after populating the host-private tree, children before parents. */
export async function applyDirectoryModes(
  root: string,
  directories: readonly CandidateDirectory[],
  guard: () => void,
): Promise<void> {
  let index = directories.length;
  try {
    while (index > 0) {
      const directory = directories[--index];
      if (!directory) throw new Error("Missing candidate directory");
      guard();
      const target = join(root, directory.path);
      await chmod(target, directory.mode);
      if (((await lstat(target)).mode & 0o7777) !== directory.mode)
        throw new Error(`Cannot preserve directory mode: ${directory.path}`);
    }
    guard();
  } catch (error) {
    await restoreDirectoryAccess(root, directories.slice(index));
    throw error;
  }
}

/** The copy is private and stopped. Restore owner access so its contents can be removed. */
async function restoreDirectoryAccess(root: string, directories: readonly CandidateDirectory[]) {
  for (const directory of directories) {
    if ((directory.mode & 0o700) !== 0o700) await chmod(join(root, directory.path), 0o700);
  }
}

/** Copy and identify a stopped implementer's private tree, rejecting unsupported entries. */
export async function freezeCandidate(
  root: string,
  guard: () => void,
): Promise<IndependentCandidate> {
  guard();
  const destination = await mkdtemp(join(await realpath(tmpdir()), "lorelum-runner-"));
  try {
    const frozen = await inspectCandidate(root, guard, undefined, destination);
    await applyDirectoryModes(destination, frozen.directories, guard);
    return {
      ...frozen,
      async remove() {
        await restoreDirectoryAccess(destination, frozen.directories);
        await rm(destination, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}
