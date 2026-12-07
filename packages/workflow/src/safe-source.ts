import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** A live capability: closing it prevents any further source reads. */
export interface SafeSourceRoot {
  readonly dev: string;
  readonly ino: string;
  close(): Promise<void>;
}

const helper = resolve(
  fileURLToPath(new URL("..", import.meta.url)),
  "dist/native/safe-source-helper",
);
const maxOutput = 256 * 1024 * 1024;
const sessions = new WeakMap<SafeSourceRoot, SourceSession>();
const empty = Buffer.alloc(0);
const loneSurrogate = /[\uD800-\uDFFF]/u;

type Operation = "F" | "D" | "V";
type SignalScope = "startup" | "lifetime";
type FileReply = { data: Buffer; mode: number };

class EntryError extends Error {}

/** The helper owns the pinned root FD. Each request owns the pipes through its final reply. */
class SourceSession {
  readonly child;
  readonly closed: Promise<void>;
  private readonly output: AsyncIterator<Buffer>;
  private spare: Buffer = empty;
  private tail = Promise.resolve();
  private stopped = false;

  constructor(readonly root: string) {
    this.child = spawn(helper, [root], { stdio: ["pipe", "pipe", "ignore"] });
    this.output = this.child.stdout[Symbol.asyncIterator]();
    const { promise, resolve: closed } = Promise.withResolvers<void>();
    this.closed = promise;
    this.child.once("close", () => {
      this.stopped = true;
      closed();
    });
    this.child.on("error", this.stop);
    this.child.stdin.on("error", this.stop);
  }

  readonly stop = (): void => {
    if (this.stopped) return;
    this.stopped = true;
    this.child.kill("SIGKILL");
    this.child.stdin.destroy();
    this.child.stdout.destroy();
  };

  async close(): Promise<void> {
    this.stop();
    await this.closed;
  }

  private async take(size: number): Promise<Buffer> {
    if (!size) return empty;
    let result: Buffer | undefined;
    let offset = 0;
    while (offset < size) {
      if (!this.spare.length) {
        const chunk = await this.output.next();
        if (chunk.done) throw new Error("Incomplete secure source response");
        this.spare = chunk.value;
      }
      const count = Math.min(this.spare.length, size - offset);
      const part = this.spare.subarray(0, count);
      this.spare = this.spare.subarray(count);
      if (count === size) return part;
      result ??= Buffer.allocUnsafe(size);
      part.copy(result, offset);
      offset += count;
    }
    return result!;
  }

  async pin(signal: AbortSignal | undefined, scope: SignalScope): Promise<SafeSourceRoot> {
    if (signal && scope === "lifetime") {
      this.child.once("close", () => signal.removeEventListener("abort", this.stop));
    }
    signal?.addEventListener("abort", this.stop, { once: true });
    if (signal?.aborted) this.stop();
    try {
      const hello = await this.take(17);
      signal?.throwIfAborted();
      if (this.stopped || hello[0] !== 0x52) throw new Error("Unable to pin secure source root");
      const capability = Object.freeze({
        dev: hello.readBigUInt64BE(1).toString(),
        ino: hello.readBigUInt64BE(9).toString(),
        close: () => this.close(),
      });
      sessions.set(capability, this);
      return capability;
    } catch (error) {
      await this.close();
      signal?.throwIfAborted();
      throw error;
    } finally {
      if (scope === "startup") signal?.removeEventListener("abort", this.stop);
    }
  }

  async request(
    op: Operation,
    path: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<FileReply | null> {
    signal?.throwIfAborted();
    if (this.stopped) throw new Error("Closed secure source root");
    const bytes = Buffer.byteLength(path);
    if (
      op !== "V" &&
      (bytes >= 4096 ||
        path.includes("\\") ||
        path.includes("\0") ||
        loneSurrogate.test(path) ||
        path.split("/").some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git"))
    ) {
      throw new Error("Invalid secure source path");
    }
    // Interrupting a frame invalidates the session, including queued requests.
    const abort = () => this.stop();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const response = this.tail.then(async () => {
      if (this.stopped) throw new Error("Closed secure source root");
      const frame = Buffer.allocUnsafe(9 + bytes);
      frame[0] = op.charCodeAt(0);
      frame.writeUInt32BE(limit, 1);
      frame.writeUInt32BE(bytes, 5);
      frame.write(path, 9);
      this.child.stdin.write(frame);
      const header = await this.take(9);
      const kind = String.fromCharCode(header[0]!);
      const mode = header.readUInt32BE(1);
      const size = header.readUInt32BE(5);
      if (!size && !mode) {
        if (kind === "L") throw new EntryError("Secure source exceeds output limit");
        if (kind === "E") throw new EntryError("Secure source entry unavailable");
        if (kind === "M" && op !== "V" && limit >= 2) return null;
        if (kind === "V" && op === "V") return null;
      }
      if (kind === "D" && op === "D" && !size && mode <= 0o7777) return { mode, data: empty };
      if (kind !== "F" || op !== "F" || mode > 0o777 || size + 3 + String(mode).length > limit)
        throw new Error("Invalid secure source response");
      const data = await this.take(size);
      if ((await this.take(1))[0] !== 0x41) throw new Error("Unverified secure source response");
      return { mode, data };
    });
    this.tail = response.then(
      () => {},
      (error) => {
        if (!(error instanceof EntryError)) this.stop();
      },
    );
    try {
      const result = await response;
      if (this.stopped) throw new Error("Closed secure source root");
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
      signal?.throwIfAborted();
    }
  }
}

function validateRoot(root: string): void {
  if (process.platform !== "linux") throw new Error("Secure source reading requires Linux openat2");
  if (
    !isAbsolute(root) ||
    resolve(root) !== root ||
    root.includes("\0") ||
    loneSurrogate.test(root)
  ) {
    throw new Error("Source root must be an absolute normalized path");
  }
}

/** By default the signal owns the reader. A startup signal is released once the root is pinned. */
export async function safeSourceRoot(
  root: string,
  signal?: AbortSignal,
  scope: SignalScope = "lifetime",
): Promise<SafeSourceRoot> {
  validateRoot(root);
  signal?.throwIfAborted();
  return new SourceSession(root).pin(signal, scope);
}

function sessionFor(root: string, capability: SafeSourceRoot): SourceSession {
  const session = sessions.get(capability);
  if (!session || root !== session.root) throw new Error("Invalid secure source root");
  return session;
}

/** Revalidate the named directory against the pinned inode, including for an empty tree. */
export async function verifySafeSourceRoot(
  root: string,
  capability: SafeSourceRoot,
  signal?: AbortSignal,
): Promise<void> {
  await sessionFor(root, capability).request("V", "", 0, signal);
}

/** Read one explicitly selected path beneath the live, identified root. */
export async function readSafeSource(
  root: string,
  path: string,
  expectedRoot: SafeSourceRoot,
  signal?: AbortSignal,
  maxOutputBytes = maxOutput,
): Promise<FileReply | null> {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new Error("Invalid secure source output limit");
  }
  return sessionFor(root, expectedRoot).request(
    "F",
    path,
    Math.min(maxOutput, maxOutputBytes),
    signal,
  );
}

/** Inspect one selected directory without opening or enumerating its contents. */
export async function readSafeDirectoryMode(
  root: string,
  path: string,
  expectedRoot: SafeSourceRoot,
  signal?: AbortSignal,
): Promise<number | null> {
  return (await sessionFor(root, expectedRoot).request("D", path, 16, signal))?.mode ?? null;
}
