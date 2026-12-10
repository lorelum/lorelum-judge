import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { identityOf } from "@lorelum/judge-protocol";
import { ExecutionFailure } from "./execution-failure.js";
import { safePath } from "./execution-paths.js";
import { captureWorkspaceRecord } from "./execution-records.js";
import { fileEntry, type TreeEntry, writePrivateTree } from "./private-tree.js";
import {
  readSafeDirectoryMode,
  readSafeSource,
  type SafeSourceRoot,
  safeSourceRoot,
  verifySafeSourceRoot,
} from "./safe-source.js";

/** A review item, not an authorization to disclose or execute anything. */
export interface WorkspaceCandidate {
  readonly path: string;
  readonly origin: "committed" | "modified" | "untracked";
  readonly status: "present" | "deleted" | "excluded";
  readonly exclusionReason: string | null;
  readonly contentIdentity: string | null;
  readonly mode: number | null;
  readonly size: number | null;
}

export interface CandidateDirectory {
  readonly path: string;
  readonly mode: number;
}

export interface WorkspaceCandidateReview {
  readonly root: string;
  readonly rootIdentity: { readonly dev: string; readonly ino: string };
  readonly gitIdentity: string;
  readonly identity: string;
  readonly candidates: readonly WorkspaceCandidate[];
  readonly directories: readonly CandidateDirectory[];
}
const sourceRoots = new WeakMap<WorkspaceCandidateReview, SafeSourceRoot>();

/** Move the pinned reader only after the session's detached record is valid. */
export function transferWorkspaceReview(review: WorkspaceCandidateReview) {
  const root = sourceRoots.get(review);
  if (!root) throw new Error("Workspace review has no live source capability");
  const copied = structuredClone(review);
  const record = captureWorkspaceRecord(copied);
  sourceRoots.delete(review);
  sourceRoots.set(copied, root);
  return { review: copied, record };
}

/** Close the pinned source root when the host abandons or completes the review. */
export async function closeWorkspaceReview(review: WorkspaceCandidateReview): Promise<void> {
  const root = sourceRoots.get(review);
  sourceRoots.delete(review);
  if (root) await root.close();
}

/** Exclusions are explicit user/host decisions, not a claim that other files are nonsensitive. */
export interface WorkspaceExclusion {
  readonly path: string;
  readonly reason: string;
}

async function gitOutput(
  root: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  if (signal && process.platform !== "linux")
    throw new Error("Cancellable Git process-tree cleanup requires Linux");
  signal?.throwIfAborted();
  const { promise, resolve: resolveOutput, reject } = Promise.withResolvers<Buffer>();
  const child = spawn(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "credential.helper=",
      "-c",
      "core.pager=cat",
      ...args,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_PAGER: "cat",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform === "linux",
    },
  );
  const terminate = () => {
    if (process.platform === "linux" && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    } else child.kill("SIGKILL");
  };
  const chunks: Buffer[] = [];
  let outputBytes = 0;
  let outputError: Error | undefined;
  child.stdout.on("data", (chunk: Buffer) => {
    outputBytes += chunk.length;
    if (outputBytes > 64 * 1024 * 1024) {
      outputError = new Error("Git output exceeded the maximum buffer");
      terminate();
    } else chunks.push(chunk);
  });
  child.stderr.resume();
  child.once("error", reject);
  child.once("close", (code, childSignal) => {
    if (outputError) reject(outputError);
    else if (code !== 0) reject(new Error(`Git command failed (${childSignal ?? code})`));
    else resolveOutput(Buffer.concat(chunks, outputBytes));
  });
  signal?.addEventListener("abort", terminate, { once: true });
  if (signal?.aborted) terminate();
  try {
    const result = await promise;
    signal?.throwIfAborted();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result);
  } finally {
    signal?.removeEventListener("abort", terminate);
    terminate();
  }
}

async function git(root: string, args: readonly string[], signal?: AbortSignal): Promise<string[]> {
  return (await gitOutput(root, args, signal)).split("\0").filter(Boolean);
}

async function gitMetadataIdentity(root: string, signal?: AbortSignal): Promise<string> {
  const head = await gitOutput(root, ["rev-parse", "--verify", "HEAD"], signal);
  const index = await gitOutput(root, ["ls-files", "--stage", "--debug", "-z"], signal);
  const config = await gitOutput(
    root,
    ["config", "--local", "--no-includes", "--null", "--list"],
    signal,
  );
  const result = identityOf("workflow-git-metadata/v1", { head, index, config });
  if (!result.ok) throw new Error("Cannot identify Git metadata");
  return result.identity;
}

/**
 * Discover and hash the real Git working tree. This function does not authorize
 * inclusion, disclosure or execution. Ignored files are included in the review so
 * that the host must explicitly exclude sensitive and unwanted material.
 * Once discovery succeeds, the review owns the pinned reader until explicitly closed.
 */
export async function discoverWorkspace(
  root: string,
  exclusions: readonly WorkspaceExclusion[],
  signal?: AbortSignal,
): Promise<WorkspaceCandidateReview> {
  signal?.throwIfAborted();
  if (/[\r\n]/.test(root)) throw new Error("Project paths must not contain CR or LF");
  if (!isAbsolute(root)) throw new Error("Project root must be absolute");
  const absolute = resolve(root);
  if ((await realpath(absolute)) !== absolute)
    throw new Error("Project root must not traverse symbolic links");
  const rootHandle = await safeSourceRoot(absolute, signal, "startup");
  try {
    const review = await inspectWorkspace(absolute, rootHandle, exclusions, signal);
    signal?.throwIfAborted();
    sourceRoots.set(review, rootHandle);
    return review;
  } catch (error) {
    await rootHandle.close();
    throw error;
  }
}

async function inspectWorkspace(
  absolute: string,
  rootHandle: SafeSourceRoot,
  exclusions: readonly WorkspaceExclusion[],
  signal?: AbortSignal,
  visit?: (entry: TreeEntry) => Promise<void>,
  approvedGitIdentity?: string,
): Promise<WorkspaceCandidateReview> {
  const rootIdentity = { dev: rootHandle.dev, ino: rootHandle.ino };
  const gitIdentity = await gitMetadataIdentity(absolute, signal);
  if (approvedGitIdentity !== undefined && gitIdentity !== approvedGitIdentity)
    throw new ExecutionFailure(
      "precondition_changed",
      "Workspace changed after review: Git metadata",
    );
  const topOutput = await gitOutput(absolute, ["rev-parse", "--show-toplevel"], signal);
  const top = topOutput.endsWith("\n") ? topOutput.slice(0, -1) : topOutput;
  if (resolve(top) !== absolute || relative(absolute, top).split(sep).includes(".."))
    throw new Error("Expected Git project root");
  const excluded = new Map<string, string>();
  for (const item of exclusions) {
    if (!safePath(item.path) || !item.reason.trim() || excluded.has(item.path))
      throw new Error("Invalid exclusion");
    excluded.set(item.path, item.reason);
  }
  if ((await git(absolute, ["ls-files", "--unmerged", "-z"], signal)).length)
    throw new Error("Unmerged Git index entries are unsupported");
  // `git diff` trusts these index flags and can miss actual working-tree bytes.
  // -v lowercases assume-unchanged entries; S denotes skip-worktree.
  const indexTags = await git(absolute, ["ls-files", "-v", "-z", "--cached"], signal);
  if (indexTags.some((entry) => entry[0] === "S" || /^[a-z] /.test(entry)))
    throw new Error("Git index contains assume-unchanged or skip-worktree entries");
  const untracked = new Set(await git(absolute, ["ls-files", "-z", "--others"], signal));
  const paths = new Set(untracked);
  for (const entry of indexTags) {
    if (entry[1] !== " ") throw new Error("Invalid Git index tag");
    paths.add(entry.slice(2));
  }

  // Only parents of included Git paths belong in the snapshot, even for a deleted tracked file.
  const parents = new Set<string>();
  for (const path of paths) {
    if (/[\r\n]/.test(path)) throw new Error("Unsupported Git path (including CR or LF)");
    if (!safePath(path)) throw new Error("Unsupported Git path");
    if (excluded.has(path)) continue;
    for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1))
      parents.add(path.slice(0, end));
  }
  for (const path of excluded.keys())
    if (!paths.has(path)) throw new Error("Excluded path does not exactly match a Git candidate");
  const diffFlags = [
    "--name-only",
    "-z",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--ignore-submodules=all",
  ];
  const modified = new Set([
    ...(await git(absolute, ["diff", ...diffFlags], signal)),
    ...(await git(absolute, ["diff", "--cached", ...diffFlags], signal)),
  ]);
  const directories: CandidateDirectory[] = [];
  for (const path of [...parents].sort()) {
    const mode = await readSafeDirectoryMode(absolute, path, rootHandle, signal);
    if (mode !== null) {
      directories.push({ path, mode });
      if (visit) await visit({ kind: "directory", path, mode });
    }
  }
  const candidates: WorkspaceCandidate[] = [];
  for (const path of [...paths].sort()) {
    signal?.throwIfAborted();
    const origin = untracked.has(path)
      ? "untracked"
      : modified.has(path)
        ? "modified"
        : "committed";
    const exclusionReason = excluded.get(path) ?? null;
    const source =
      exclusionReason === null ? await readSafeSource(absolute, path, rootHandle, signal) : null;
    const file = source && fileEntry(path, source);
    if (file && visit) await visit(file);
    candidates.push({
      path,
      origin,
      status: exclusionReason !== null ? "excluded" : file ? "present" : "deleted",
      exclusionReason,
      contentIdentity: file?.identity ?? null,
      mode: file?.mode ?? null,
      size: file?.data.byteLength ?? null,
    });
  }
  if ((await gitMetadataIdentity(absolute, signal)) !== gitIdentity)
    throw new ExecutionFailure("precondition_changed", "Git metadata changed during discovery");
  // HEAD and the index do not include untracked paths (including ignored files).
  const finalUntracked = await git(absolute, ["ls-files", "-z", "--others"], signal);
  if (
    finalUntracked.length !== untracked.size ||
    finalUntracked.some((path) => !untracked.has(path))
  )
    throw new ExecutionFailure("precondition_changed", "Workspace changed during inventory");
  await verifySafeSourceRoot(absolute, rootHandle, signal);
  signal?.throwIfAborted();
  const review = { root: absolute, rootIdentity, gitIdentity, candidates, directories };
  const identity = identityOf("workflow-workspace-candidates/v1", review);
  if (!identity.ok) throw new Error("Unable to identify workspace candidates");
  return { ...review, identity: identity.identity };
}

export interface WorkspaceSnapshot {
  readonly root: string;
  readonly baseline: ReadonlyMap<string, TreeEntry>;
  remove(): Promise<void>;
}

/** Create a private snapshot using only securely opened, rechecked source bytes. */
export async function createWorkspaceSnapshot(
  reviewed: WorkspaceCandidateReview,
  guard: () => void,
  signal?: AbortSignal,
): Promise<WorkspaceSnapshot> {
  const pinnedRoot = sourceRoots.get(reviewed);
  if (!pinnedRoot) throw new Error("Workspace review has no live source capability");
  const captured = structuredClone(reviewed);
  const exclusions = captured.candidates
    .filter((item) => item.status === "excluded")
    .map((item) => ({ path: item.path, reason: item.exclusionReason ?? "" }));
  guard();
  await verifySafeSourceRoot(captured.root, pinnedRoot, signal);
  const expectedFiles = new Map(captured.candidates.map((item) => [item.path, item]));
  const expectedDirs = new Map(captured.directories.map((item) => [item.path, item.mode]));
  const copy = await writePrivateTree(
    captured.root,
    "lorelum-workflow-",
    guard,
    async (write) => {
      const baseline = new Map<string, TreeEntry>();
      const copyReviewedEntry = async (entry: TreeEntry) => {
        guard();
        if (entry.kind === "file") {
          const expected = expectedFiles.get(entry.path);
          if (
            expected?.status !== "present" ||
            expected.mode !== entry.mode ||
            expected.size !== entry.data.byteLength ||
            expected.contentIdentity !== entry.identity
          )
            throw new ExecutionFailure(
              "precondition_changed",
              `Workspace changed after review: ${entry.path}`,
            );
        } else if (expectedDirs.get(entry.path) !== entry.mode) {
          throw new ExecutionFailure(
            "precondition_changed",
            `Workspace changed after review: ${entry.path}`,
          );
        }
        await write(entry);
        baseline.set(entry.path, entry);
      };
      const current = await inspectWorkspace(
        captured.root,
        pinnedRoot,
        exclusions,
        signal,
        copyReviewedEntry,
        captured.gitIdentity,
      );
      guard();
      if (current.identity !== captured.identity)
        throw new ExecutionFailure("precondition_changed", "Workspace changed after review");
      return baseline;
    },
    signal,
  );
  return { root: copy.root, baseline: copy.value, remove: copy.remove };
}
