import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safePath } from "../src/execution-paths.js";
import {
  readSafeDirectoryMode,
  readSafeSource,
  type SafeSourceRoot,
  safeSourceRoot,
  verifySafeSourceRoot,
} from "../src/safe-source.js";

test("validates selected paths as lossless UTF-8 within the native pathname limit", () => {
  expect(safePath("dir/\u{1f600}")).toBe(true);
  expect(safePath("dir/\ud800")).toBe(false);
  expect(safePath("dir/\udfff")).toBe(false);
  expect(safePath(`${"é".repeat(2047)}a`)).toBe(true);
  expect(safePath("é".repeat(2048))).toBe(false);
  expect(safePath(".")).toBe(false);
  expect(safePath(".", true)).toBe(true);
});

describe.skipIf(process.platform !== "linux")("openat2 source reader", () => {
  test("limits file content bytes, rejects links and verifies the named root", async () => {
    const base = await mkdtemp(join(tmpdir(), "safe-source-"));
    const root = join(base, "root");
    let identity: SafeSourceRoot | undefined;
    try {
      await mkdir(root);
      await writeFile(join(root, "file"), "allowed");
      await chmod(join(root, "file"), 0o640);
      await writeFile(join(base, "secret"), "secret");
      await symlink(join(base, "secret"), join(root, "symbolic"));
      await symlink(base, join(root, "ancestor"));
      await symlink(root, join(base, "root-link"));
      await link(join(base, "secret"), join(root, "hard"));
      identity = await safeSourceRoot(root);
      const file = await readSafeSource(root, "file", identity);
      expect(file?.data.toString()).toBe("allowed");
      expect(file?.mode).toBe(0o640);
      expect((await readSafeSource(root, "file", identity, undefined, 7))?.data.toString()).toBe(
        "allowed",
      );
      await expect(readSafeSource(root, "file", identity, undefined, 6)).rejects.toThrow(
        "output limit",
      );
      expect(await readSafeSource(root, "missing", identity, undefined, 0)).toBeNull();
      await expect(readSafeSource(root, "file", identity, undefined, -1)).rejects.toThrow(
        "output limit",
      );
      expect(await readSafeSource(root, "missing", identity)).toBeNull();
      await expect(readSafeSource(root, "symbolic", identity)).rejects.toThrow(
        'Secure source entry unavailable: "symbolic"',
      );
      await expect(readSafeSource(root, "hard", identity)).rejects.toThrow();
      await expect(readSafeSource(root, "../secret", identity)).rejects.toThrow();
      await expect(readSafeSource(root, "ancestor/secret", identity)).rejects.toThrow();
      await expect(readSafeSource(root, ".git/config", identity)).rejects.toThrow();
      await expect(safeSourceRoot(join(base, "root-link"))).rejects.toThrow();
      await rename(root, join(base, "original"));
      await mkdir(root);
      await writeFile(join(root, "file"), "replacement");
      expect((await readSafeSource(root, "file", identity))?.data.toString()).toBe("allowed");
      await expect(verifySafeSourceRoot(root, identity)).rejects.toThrow();
      await identity.close();
      await expect(readSafeSource(root, "file", identity)).rejects.toThrow();
    } finally {
      await identity?.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  test("matches concurrent replies to the selected files and directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "safe-source-batch-"));
    const pinned = await safeSourceRoot(root);
    try {
      const large = Buffer.alloc(192 * 1024, 0x61);
      await mkdir(join(root, "nested"));
      await chmod(join(root, "nested"), 0o710);
      await writeFile(join(root, "nested", "large"), large);
      await writeFile(join(root, "line\nbreak"), Buffer.from([0, 13, 10, 255]));
      await writeFile(join(root, "empty"), "");
      const [first, directory, missing, second, zero] = await Promise.all([
        readSafeSource(root, "nested/large", pinned),
        readSafeDirectoryMode(root, "nested", pinned),
        readSafeSource(root, "missing", pinned),
        readSafeSource(root, "line\nbreak", pinned),
        readSafeSource(root, "empty", pinned, undefined, 0),
        verifySafeSourceRoot(root, pinned),
      ]);
      expect(first?.data.equals(large)).toBe(true);
      expect(directory).toBe(0o710);
      expect(missing).toBeNull();
      expect(second?.data).toEqual(Buffer.from([0, 13, 10, 255]));
      expect(zero?.data.length).toBe(0);
    } finally {
      await pinned.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an entry error preserves the next queued file reply", async () => {
    const root = await mkdtemp(join(tmpdir(), "safe-source-entry-"));
    const pinned = await safeSourceRoot(root);
    try {
      await mkdir(join(root, "directory"));
      await writeFile(join(root, "file"), "next");
      const unavailable = readSafeSource(root, "directory", pinned);
      const next = readSafeSource(root, "file", pinned);
      await expect(unavailable).rejects.toThrow('Secure source entry unavailable: "directory"');
      expect((await next)?.data.toString()).toBe("next");
    } finally {
      await pinned.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)("an open failure leaves the reader usable", async () => {
    const root = await mkdtemp(join(tmpdir(), "safe-source-permission-"));
    const pinned = await safeSourceRoot(root);
    try {
      const file = join(root, "file");
      await writeFile(file, "readable again");
      await chmod(file, 0);
      await expect(readSafeSource(root, "file", pinned)).rejects.toThrow(
        'Secure source entry unavailable: "file"',
      );
      await chmod(file, 0o600);
      expect((await readSafeSource(root, "file", pinned))?.data.toString()).toBe("readable again");
    } finally {
      await pinned.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reaps a cancelled reader during startup and interrupts outstanding reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "safe-source-cancel-"));
    let pinned: SafeSourceRoot | undefined;
    try {
      for (const scope of ["startup", "lifetime"] as const) {
        const startup = new AbortController();
        const opening = safeSourceRoot(root, startup.signal, scope);
        startup.abort(new Error("cancel startup"));
        await expect(opening).rejects.toThrow("cancel startup");
      }

      await writeFile(join(root, "file"), "contents");
      pinned = await safeSourceRoot(root);
      const reading = new AbortController();
      const replies = Promise.allSettled([
        readSafeSource(root, "file", pinned, reading.signal),
        readSafeSource(root, "file", pinned),
      ]);
      await Promise.resolve();
      reading.abort(new Error("cancel read"));
      expect((await replies).map((reply) => reply.status)).toEqual(["rejected", "rejected"]);
      await pinned.close();
      await expect(readSafeSource(root, "file", pinned)).rejects.toThrow();
    } finally {
      await pinned?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("aborting the root lifetime signal closes an idle pinned reader", async () => {
    const root = await mkdtemp(join(tmpdir(), "safe-source-lifetime-"));
    const lifetime = new AbortController();
    let pinned: SafeSourceRoot | undefined;
    try {
      pinned = await safeSourceRoot(root, lifetime.signal);
      lifetime.abort();
      await expect(verifySafeSourceRoot(root, pinned)).rejects.toThrow("Closed secure source root");
    } finally {
      await pinned?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("never reads through an ancestor repeatedly replaced by an outside symlink", async () => {
    const base = await mkdtemp(join(tmpdir(), "safe-source-race-"));
    const root = join(base, "root");
    const outside = join(base, "outside");
    await mkdir(root);
    await mkdir(outside);
    await mkdir(join(root, "dir"));
    await writeFile(join(root, "dir", "file"), "allowed");
    await writeFile(join(outside, "file"), "secret");
    const identity = await safeSourceRoot(root);
    const attacker = spawn(
      process.execPath,
      [
        "-e",
        `
      const fs = require('node:fs');
      const [root, outside] = process.argv.slice(1);
      const dir = root + '/dir', held = root + '/held';
      process.stdout.write('ready\\n');
      for (;;) {
        fs.renameSync(dir, held);
        fs.symlinkSync(outside, dir);
        fs.unlinkSync(dir);
        fs.renameSync(held, dir);
      }
    `,
        root,
        outside,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await once(attacker.stdout!, "data");
      for (let i = 0; i < 100; i++) {
        let file: { data: Buffer; mode: number } | null;
        try {
          file = await readSafeSource(root, "dir/file", identity);
        } catch (error) {
          // Resolution races may fail closed (EAGAIN, ENOENT, or ELOOP).
          expect(error).toBeInstanceOf(Error);
          continue;
        }
        if (file) expect(file.data.toString()).toBe("allowed");
      }
    } finally {
      attacker.kill("SIGKILL");
      await once(attacker, "exit");
      await identity.close();
      await rm(base, { recursive: true, force: true });
    }
  });
});
