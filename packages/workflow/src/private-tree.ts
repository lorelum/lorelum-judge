import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  realpath,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { byteIdentity } from "@lorelum/judge-protocol";

export type TreeEntry =
  | { readonly kind: "directory"; readonly path: string; readonly mode: number }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly mode: number;
      readonly data: Uint8Array;
      readonly identity: string;
    };

export function fileEntry(path: string, file: { mode: number; data: Uint8Array }) {
  return {
    kind: "file" as const,
    path,
    mode: file.mode,
    data: file.data,
    identity: byteIdentity(file.data),
  };
}

/** The host owns the stopped tree. Remove children before parents, without following symlinks. */
async function removePrivateTree(
  root: string,
  created: { dev: bigint; ino: bigint },
): Promise<void> {
  const rootStat = await lstat(root, { bigint: true });
  if (rootStat.dev !== created.dev || rootStat.ino !== created.ino)
    throw new Error("Private cleanup root changed");
  const separator = Buffer.from(sep);
  const removeDirectory = async (directory: Buffer, stat: typeof rootStat): Promise<void> => {
    if (!stat.isDirectory() || stat.dev !== rootStat.dev)
      throw new Error("Private cleanup directory changed");
    if ((stat.mode & 0o700n) !== 0o700n) await chmod(directory, 0o700);
    // @ts-expect-error Node and Bun support raw names here; the Node declaration omits "buffer".
    const entries = await opendir(directory, { encoding: "buffer" });
    for await (const entry of entries) {
      // Node returns a Dirent with a raw name; Bun 1.4 returns the raw name directly.
      const name = Buffer.isBuffer(entry) ? entry : entry.name;
      if (!Buffer.isBuffer(name)) throw new Error("Private cleanup requires raw filenames");
      const path = Buffer.concat([directory, separator, name]);
      const child = await lstat(path, { bigint: true });
      if (child.isDirectory()) await removeDirectory(path, child);
      else await unlink(path);
    }
    await rmdir(directory);
  };
  await removeDirectory(Buffer.from(root), rootStat);
}

/** Populate only from verified entries, with parents created before their children. */
export async function writePrivateTree<T>(
  source: string,
  prefix: string,
  guard: () => void,
  populate: (write: (entry: TreeEntry) => Promise<void>) => Promise<T>,
  signal?: AbortSignal,
): Promise<{ root: string; value: T; remove(): Promise<void> }> {
  guard();
  const parent = await realpath(tmpdir());
  if (parent === source || parent.startsWith(source.endsWith(sep) ? source : `${source}${sep}`))
    throw new Error("Private snapshot must be outside the original project");
  const root = await mkdtemp(join(parent, prefix));
  const directories: { path: string; mode: number }[] = [];
  const created = await lstat(root, { bigint: true });
  let removal: Promise<void> | undefined;
  const remove = () =>
    (removal ??= removePrivateTree(root, created).catch((error: unknown) => {
      removal = undefined;
      throw error;
    }));
  try {
    const value = await populate(async (entry) => {
      guard();
      const target = join(root, entry.path);
      if (entry.kind === "directory") {
        await mkdir(target, { mode: 0o700 });
        directories.push(entry);
      } else {
        await writeFile(target, entry.data, {
          flag: "wx",
          mode: 0o600,
          ...(signal ? { signal } : {}),
        });
        guard();
        await chmod(target, entry.mode);
        if (((await lstat(target)).mode & 0o777) !== entry.mode)
          throw new Error(`Cannot preserve file mode: ${entry.path}`);
      }
    });
    // Restrictive parent modes may prevent access to children after finalization.
    for (const directory of directories.reverse()) {
      guard();
      const target = join(root, directory.path);
      await chmod(target, directory.mode);
      if (((await lstat(target)).mode & 0o7777) !== directory.mode)
        throw new Error(`Cannot preserve directory mode: ${directory.path}`);
    }
    guard();
    return { root, value, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
