import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectFailureDiff,
  compareCandidate,
  freezeCandidate,
  type IndependentCandidate,
} from "../src/frozen-candidate.js";
import { fileEntry, type TreeEntry } from "../src/private-tree.js";

const linux = process.platform === "linux" ? describe : describe.skip;
linux("candidate diff", () => {
  test("reports mode-only changes in frozen and stopped candidates", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-mode-"));
    let runner: IndependentCandidate | undefined;
    try {
      const path = join(root, "script.sh");
      await writeFile(path, "echo ok\n");
      await chmod(path, 0o755);
      const before = fileEntry("script.sh", { data: Buffer.from("echo ok\n"), mode: 0o644 });
      const baseline = new Map([[before.path, before]]);
      runner = await freezeCandidate(root, () => {});
      const { diff: frozenDiff } = await compareCandidate(baseline, runner);
      expect(frozenDiff).toContain("old mode 644");
      expect(frozenDiff).toContain("new mode 755");
      expect(await collectFailureDiff(root, baseline)).toBe(frozenDiff);
      // A single path consumes one entry and each side's bytes exactly once.
      const byteLimit =
        "script.sh".length + before.data.byteLength * 2 + Buffer.byteLength(frozenDiff) + 1;
      expect(await collectFailureDiff(root, baseline, { entries: 1, bytes: byteLimit })).toBe(
        frozenDiff,
      );
      await expect(collectFailureDiff(root, baseline, { bytes: byteLimit - 1 })).rejects.toThrow(
        "limit",
      );
      await expect(collectFailureDiff(root, baseline, { bytes: 16 })).rejects.toThrow("limit");
      await expect(collectFailureDiff(root, baseline, { entries: 0 })).rejects.toThrow(
        "entry limit",
      );
      await expect(collectFailureDiff(root, baseline, { timeMs: 0 })).rejects.toThrow("time limit");
    } finally {
      await runner?.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retains only selected disclosure text and still detects changes to the runner", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-disclosure-"));
    let frozen: IndependentCandidate | undefined;
    try {
      await writeFile(join(root, "included"), "approved");
      await writeFile(join(root, "local-only"), "private");
      frozen = await freezeCandidate(root, () => {}, new Set(["included", "missing"]));
      expect(frozen.files.map(({ path }) => path)).toEqual(["included", "local-only"]);
      expect(frozen.disclosureFiles.map(({ path }) => path)).toEqual(["included"]);
      await writeFile(join(frozen.root, "included"), "later edit");
      expect(frozen.disclosureFiles[0]?.content).toBe("approved");
      await expect(compareCandidate(new Map(), frozen)).rejects.toThrow("Frozen candidate changed");
    } finally {
      await frozen?.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("repeated bound cleanup leaves a later workspace at the same name alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-cleanup-"));
    let replacement: string | undefined;
    let frozen: IndependentCandidate | undefined;
    try {
      await mkdir(join(root, "read-only"), { mode: 0o500 });
      frozen = await freezeCandidate(root, () => {});
      const rawDirectory = Buffer.concat([Buffer.from(`${frozen.root}/`), Buffer.from([0xff])]);
      await mkdir(rawDirectory);
      await writeFile(Buffer.concat([rawDirectory, Buffer.from([0x2f, 0xfe])]), "private");
      await chmod(rawDirectory, 0o500);
      await Promise.all([frozen.remove(), frozen.remove()]);
      replacement = frozen.root;
      await mkdir(replacement, { mode: 0o700 });
      await frozen.remove();
      expect((await lstat(replacement)).isDirectory()).toBe(true);
    } finally {
      await frozen?.remove();
      if (replacement) await rm(replacement, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

  test("identifies directory-only changes and preserves the exact tree in the check copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-directories-"));
    const copies: IndependentCandidate[] = [];
    const freeze = async (source: string) => {
      const copy = await freezeCandidate(source, () => {});
      copies.push(copy);
      return copy;
    };
    try {
      await mkdir(join(root, "old"));
      await mkdir(join(root, "kept"));
      await chmod(join(root, "old"), 0o750);
      await chmod(join(root, "kept"), 0o700);
      const original = await freeze(root);
      const baseline = new Map<string, TreeEntry>(
        original.directories.map(({ path, mode }) => [path, { kind: "directory", path, mode }]),
      );
      expect((await compareCandidate(baseline, original)).diff).toBe("");

      await chmod(join(root, "kept"), 0o1755);
      const modeOnly = await freeze(root);
      expect(modeOnly.identity).not.toBe(original.identity);
      expect((await compareCandidate(baseline, modeOnly)).changes).toEqual(["kept"]);

      await rm(join(root, "old"), { recursive: true });
      const removed = await freeze(root);
      expect(removed.identity).not.toBe(modeOnly.identity);
      await mkdir(join(root, "added/nested"), { recursive: true });
      await chmod(join(root, "added/nested"), 0o710);
      await chmod(join(root, "added"), 0o550);
      const candidate = await freeze(root);
      expect(candidate.identity).not.toBe(removed.identity);
      expect(candidate.files).toHaveLength(0);
      expect(candidate.directories).toEqual([
        { path: "added", mode: 0o550 },
        { path: "added/nested", mode: 0o710 },
        { path: "kept", mode: 0o1755 },
      ]);
      expect((await readdir(candidate.root)).sort()).toEqual(["added", "kept"]);
      expect(await readdir(join(candidate.root, "added/nested"))).toEqual([]);
      expect((await lstat(join(candidate.root, "added"))).mode & 0o7777).toBe(0o550);
      expect((await lstat(join(candidate.root, "kept"))).mode & 0o7777).toBe(0o1755);
      expect((await freeze(candidate.root)).identity).toBe(candidate.identity);
      const result = await compareCandidate(baseline, candidate);
      expect(result.changes).toEqual(["added", "added/nested", "kept"]);
      expect(result.deleted).toEqual(["old"]);
      expect(result.diff).toContain(
        '+++ "added/nested"\nold type absent\nnew type directory\nold mode absent\nnew mode 710',
      );
      expect(result.diff).toContain(
        '+++ "old"\nold type directory\nnew type absent\nold mode 750\nnew mode absent',
      );
      expect(result.diff).toContain("old mode 700\nnew mode 1755");
      expect(await collectFailureDiff(root, baseline)).toBe(result.diff);
    } finally {
      await Promise.all(copies.map((copy) => copy.remove()));
      await chmod(join(root, "added"), 0o700).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rm(root, { recursive: true, force: true });
    }
  });
});
