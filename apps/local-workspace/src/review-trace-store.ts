import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ReviewTrace, reviewTraceId, sanitizeReviewTrace } from "./review-trace.js";

const retentionMs = 7 * 24 * 60 * 60 * 1000;
const maxBytes = 64 * 1024;
const maxRecords = 128;
const privateOwner = (entry: Stats) =>
  !process.getuid || (entry.uid === process.getuid() && (entry.mode & 0o077) === 0);
const regular = (entry: Stats) => entry.isFile() && privateOwner(entry) && entry.nlink === 1;
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

/** Local, diagnostic-only journal. A restarted host may look up an ID, not resume its work. */
export function createReviewTraceStore(
  directory = join(homedir(), ".local", "state", "lorelum-judge", "review-traces"),
) {
  // Only this writer may replace files that it originally published (not legacy/unrelated files).
  const published = new Map<string, { file: Stats; start: number }>();
  function privateDirectory(create: boolean): boolean {
    if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    return !!entry && entry.isDirectory() && privateOwner(entry);
  }
  function readFile(id: string, file: Stats): ReviewTrace | null {
    if (!regular(file) || file.size <= 0 || file.size > maxBytes) return null;
    const fd = openSync(
      join(directory, `${id}.json`),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = fstatSync(fd);
      if (!regular(opened) || !sameFile(opened, file) || file.size !== opened.size) return null;
      const data = Buffer.allocUnsafe(opened.size);
      let offset = 0;
      while (offset < data.length) {
        const n = readSync(fd, data, offset, data.length - offset, null);
        if (!n) return null;
        offset += n;
      }
      const trace = sanitizeReviewTrace(JSON.parse(data.toString("utf8")));
      return trace?.id === id ? trace : null;
    } finally {
      closeSync(fd);
    }
  }
  function makeRoom(): void {
    const cutoff = Date.now() - retentionMs;
    const candidates: { id: string; file: Stats }[] = [];
    const dir = opendirSync(directory);
    try {
      let entries = 0;
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++entries > 4096) throw new Error("Review journal directory is full");
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".json") ||
          !reviewTraceId.test(entry.name.slice(0, -5))
        )
          continue;
        const file = lstatSync(join(directory, entry.name), { throwIfNoEntry: false });
        if (file && regular(file)) candidates.push({ id: entry.name.slice(0, -5), file });
      }
    } finally {
      dir.closeSync();
    }
    candidates.sort((a, b) => a.file.mtimeMs - b.file.mtimeMs);
    let remaining = candidates.length;
    for (const { id, file } of candidates) {
      if (file.mtimeMs >= cutoff && remaining < maxRecords) break;
      // Do not mistake an unrelated UUID-named file for an owned, old-format record.
      let trace: ReviewTrace | null;
      try {
        trace = readFile(id, file);
      } catch {
        trace = null;
      }
      if (trace) {
        const path = join(directory, `${id}.json`);
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (current && sameFile(current, file)) rmSync(path);
        published.delete(id);
      }
      remaining--;
    }
  }
  return {
    directory,
    read(id: string): ReviewTrace | null {
      if (typeof id !== "string" || !reviewTraceId.test(id)) return null;
      try {
        if (!privateDirectory(false)) return null;
        const file = lstatSync(join(directory, `${id}.json`), { throwIfNoEntry: false });
        if (!file || file.mtimeMs < Date.now() - retentionMs) return null;
        return readFile(id, file);
      } catch {
        return null;
      }
    },
    write(input: ReviewTrace): void {
      const trace = sanitizeReviewTrace(input);
      if (!trace || !privateDirectory(true)) throw new Error("Review journal unavailable");
      const owned = published.get(trace.id);
      const finalPath = join(directory, `${trace.id}.json`);
      if (owned) {
        const current = lstatSync(finalPath, { throwIfNoEntry: false });
        if (
          !current ||
          !sameFile(owned.file, current) ||
          !regular(current) ||
          owned.start !== trace.startedAt
        )
          throw new Error("Review journal record changed");
      } else {
        if (lstatSync(finalPath, { throwIfNoEntry: false }))
          throw new Error("Review journal ID already exists");
        makeRoom();
      }
      const temporary = join(directory, `${trace.id}.${randomUUID()}.tmp`);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        let file: Stats;
        try {
          writeFileSync(fd, JSON.stringify(trace));
          fsyncSync(fd);
          file = fstatSync(fd);
        } finally {
          closeSync(fd);
        }
        // Reserve a new name exclusively, so an ID collision never replaces someone else's
        // data. Until rename publishes the complete JSON, lookup simply returns no record.
        if (!owned) closeSync(openSync(finalPath, "wx", 0o600));
        try {
          renameSync(temporary, finalPath);
        } catch (error) {
          if (!owned) rmSync(finalPath, { force: true });
          throw error;
        }
        if (trace.status === "running") published.set(trace.id, { file, start: trace.startedAt });
        else published.delete(trace.id);
        if (process.platform !== "win32") {
          const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
          try {
            fsyncSync(dir);
          } finally {
            closeSync(dir);
          }
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}
