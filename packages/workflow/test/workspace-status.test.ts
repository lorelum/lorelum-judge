import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as source from "../src/safe-source.js";
import {
  closeWorkspaceReview,
  createWorkspaceSnapshot,
  discoverWorkspace,
  transferWorkspaceReview,
  type WorkspaceSnapshot,
} from "../src/workspace.js";

const linux = process.platform === "linux" ? describe : describe.skip;

linux("workspace Git index flags", () => {
  for (const flags of [
    ["--assume-unchanged"],
    ["--skip-worktree"],
    ["--assume-unchanged", "--skip-worktree"],
  ]) {
    test(`rejects ${flags.join(" and ")} without changing the index or working tree`, async () => {
      const root = await mkdtemp(join(tmpdir(), "workspace-status-"));
      try {
        const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
        git("init");
        git("config", "user.email", "test@example.invalid");
        git("config", "user.name", "Test");
        await writeFile(join(root, "tracked.txt"), "committed\n");
        git("add", "tracked.txt");
        git("commit", "-m", "initial");
        for (const flag of flags) git("update-index", flag, "tracked.txt");
        await writeFile(join(root, "tracked.txt"), "changed after flag\n");
        await writeFile(join(root, "untracked.txt"), "untracked\n");
        const index = await readFile(join(root, ".git", "index"));
        const tags = git("ls-files", "-v", "-z");
        const head = git("rev-parse", "HEAD");

        await expect(discoverWorkspace(root, [])).rejects.toThrow(
          "Git index contains assume-unchanged or skip-worktree entries",
        );

        expect(await readFile(join(root, ".git", "index"))).toEqual(index);
        expect(git("ls-files", "-v", "-z")).toEqual(tags);
        expect(git("rev-parse", "HEAD")).toEqual(head);
        expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("changed after flag\n");
        expect(await readFile(join(root, "untracked.txt"), "utf8")).toBe("untracked\n");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test("continues to classify modified, untracked and ignored files without flags", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-status-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(root, "tracked.txt"), "committed\n");
      await writeFile(join(root, ".gitignore"), "ignored.txt\n");
      git("add", "tracked.txt", ".gitignore");
      git("commit", "-m", "initial");
      await writeFile(join(root, "tracked.txt"), "changed\n");
      await writeFile(join(root, "untracked.txt"), "untracked\n");
      await writeFile(join(root, "ignored.txt"), "ignored\n");
      const index = await readFile(join(root, ".git", "index"));
      const review = await discoverWorkspace(root, []);
      try {
        expect(review.candidates.find((item) => item.path === "tracked.txt")?.origin).toBe(
          "modified",
        );
        expect(review.candidates.find((item) => item.path === "untracked.txt")?.origin).toBe(
          "untracked",
        );
        expect(review.candidates.find((item) => item.path === "ignored.txt")?.origin).toBe(
          "untracked",
        );
        expect(await readFile(join(root, ".git", "index"))).toEqual(index);
      } finally {
        await closeWorkspaceReview(review);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])("checks the final untracked inventory (added: %s)", async (added) => {
    const root = await mkdtemp(join(tmpdir(), "workspace-inventory-"));
    let snapshot: WorkspaceSnapshot | undefined;
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(root, "tracked"), "initial");
      git("add", "tracked");
      git("commit", "-m", "initial");
      await writeFile(join(root, "tracked"), "reviewed");
      const review = await discoverWorkspace(root, []);
      const read = source.readSafeSource;
      const reads = spyOn(source, "readSafeSource").mockImplementation(async (...args) => {
        const verified = await read(...args);
        await writeFile(join(root, "tracked"), "after copy");
        if (added) await writeFile(join(root, "untracked"), "unreviewed");
        return verified;
      });
      try {
        const copying = createWorkspaceSnapshot(review, () => {});
        if (added) await expect(copying).rejects.toThrow("Workspace changed during inventory");
        else {
          snapshot = await copying;
          expect(await readFile(join(snapshot.root, "tracked"), "utf8")).toBe("reviewed");
        }
        expect(reads).toHaveBeenCalledTimes(1);
      } finally {
        reads.mockRestore();
        await closeWorkspaceReview(review);
      }
    } finally {
      await snapshot?.remove();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("copies only reviewed Git parent directories, preserving their modes and empty parents", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-directories-"));
    let snapshot: WorkspaceSnapshot | undefined;
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      for (const name of ["included", "former", "excluded", "outside-review"]) {
        await mkdir(join(root, name));
      }
      await writeFile(join(root, "included/keep"), "keep");
      await writeFile(join(root, "former/deleted"), "removed");
      await writeFile(join(root, "excluded/skip"), "skip");
      git("add", "included/keep", "former/deleted");
      git("commit", "-m", "initial");
      await rm(join(root, "former/deleted"));
      await chmod(join(root, "former"), 0o750);
      await chmod(join(root, "included"), 0o1755);
      const review = await discoverWorkspace(root, [
        { path: "excluded/skip", reason: "local only" },
      ]);
      try {
        expect(review.directories).toEqual([
          { path: "former", mode: 0o750 },
          { path: "included", mode: 0o1755 },
        ]);
        snapshot = await createWorkspaceSnapshot(review, () => {});
        expect((await readdir(snapshot.root)).sort()).toEqual(["former", "included"]);
        expect(await readdir(join(snapshot.root, "former"))).toEqual([]);
        expect(await readFile(join(snapshot.root, "included/keep"), "utf8")).toBe("keep");
        await writeFile(join(snapshot.root, "included/keep"), "changed private copy");
        expect([...snapshot.baseline.keys()].sort()).toEqual([
          "former",
          "included",
          "included/keep",
        ]);
        const kept = snapshot.baseline.get("included/keep");
        expect(kept?.kind === "file" && Buffer.from(kept.data).toString("utf8")).toBe("keep");
        for (const directory of review.directories) {
          expect((await lstat(join(snapshot.root, directory.path))).mode & 0o7777).toBe(
            directory.mode,
          );
          expect(snapshot.baseline.get(directory.path)).toEqual({
            kind: "directory",
            ...directory,
          });
        }
        await writeFile(join(root, "included/keep"), "new bytes");
        await expect(createWorkspaceSnapshot(review, () => {})).rejects.toThrow(
          "Workspace changed",
        );
        await writeFile(join(root, "included/keep"), "keep");
        git("config", "workflow.snapshot-test", "changed");
        await expect(createWorkspaceSnapshot(review, () => {})).rejects.toThrow(
          "Workspace changed",
        );
        git("config", "--unset", "workflow.snapshot-test");
        await chmod(join(root, "former"), 0o700);
        await expect(createWorkspaceSnapshot(review, () => {})).rejects.toThrow(
          "Workspace changed",
        );
      } finally {
        await closeWorkspaceReview(review);
      }
    } finally {
      await snapshot?.remove();
      await rm(root, { recursive: true, force: true });
    }
  });
});

linux("workspace path fidelity", () => {
  test("reads and snapshots only the exact included name, preserving spaces and a UTF-8 BOM", async () => {
    const base = await mkdtemp(join(tmpdir(), "workspace-whitespace-"));
    const root = join(base, "project ");
    const reads = spyOn(source, "readSafeSource");
    let snapshot: WorkspaceSnapshot | undefined;
    try {
      await mkdir(root);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init");
      await writeFile(join(root, "note"), "reviewed");
      await writeFile(join(root, "note "), "must stay local");
      git("add", "note", "note ");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      // As the first untracked path this starts the entire NUL-delimited Git response.
      const bom = "\uFEFFprivate";
      await writeFile(join(root, bom), "also private");
      const review = await discoverWorkspace(root, [
        { path: "note ", reason: "sensitive" },
        { path: bom, reason: "sensitive" },
      ]);
      try {
        expect(review.root).toBe(root);
        expect(
          review.candidates
            .filter((item) => item.status === "excluded")
            .map((item) => [item.path, item.contentIdentity, item.size]),
        ).toEqual([
          ["note ", null, null],
          [bom, null, null],
        ]);
        snapshot = await createWorkspaceSnapshot(review, () => {});
        expect(await readdir(snapshot.root)).toEqual(["note"]);
        expect(await readFile(join(snapshot.root, "note"), "utf8")).toBe("reviewed");
        expect([...snapshot.baseline.keys()]).toEqual(["note"]);
        expect(new Set(reads.mock.calls.map(([, path]) => path))).toEqual(new Set(["note"]));
      } finally {
        await closeWorkspaceReview(review);
      }
    } finally {
      reads.mockRestore();
      await snapshot?.remove();
      await rm(base, { recursive: true, force: true });
    }
  });

  test.each(["\n", "\r"])(
    "rejects ambiguous names (%j) before any candidate read",
    async (separator) => {
      const root = await mkdtemp(join(tmpdir(), "workspace-line-break-"));
      const reads = spyOn(source, "readSafeSource");
      try {
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: root, stdio: "ignore" });
        git("init");
        git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "base",
        );
        for (const path of ["a-first", "one", "two", `one${separator}two`])
          await writeFile(join(root, path), path);
        await expect(
          discoverWorkspace(root, [
            { path: "one", reason: "private" },
            { path: "two", reason: "private" },
          ]),
        ).rejects.toThrow("Unsupported Git path");
        expect(reads).not.toHaveBeenCalled();
      } finally {
        reads.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

linux("workspace review lifetime", () => {
  test("transfers the live reader to one owner independently of discovery cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-lifetime-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
      git("init");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Test");
      await writeFile(join(root, "tracked.txt"), "reviewed\n");
      git("add", "tracked.txt");
      git("commit", "-m", "initial");
      const discovery = new AbortController();
      const review = await discoverWorkspace(root, [], discovery.signal);
      const owned = transferWorkspaceReview(review);
      try {
        discovery.abort();
        expect(() => transferWorkspaceReview(review)).toThrow("no live source capability");
        await closeWorkspaceReview(review);
        const snapshot = await createWorkspaceSnapshot(owned.review, () => {});
        try {
          expect(await readFile(join(snapshot.root, "tracked.txt"), "utf8")).toBe("reviewed\n");
        } finally {
          await snapshot.remove();
        }
      } finally {
        await closeWorkspaceReview(owned.review);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
