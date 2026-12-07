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
async function removePrivateTree(root: string): Promise<void> {
  const rootStat = await lstat(root);
  const removeDirectory = async (directory: string, stat: typeof rootStat): Promise<void> => {
    if (!stat.isDirectory() || stat.dev !== rootStat.dev)
      throw new Error("Private cleanup directory changed");
    if ((stat.mode & 0o700) !== 0o700) await chmod(directory, 0o700);
    const entries = await opendir(directory);
    for await (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await removeDirectory(path, await lstat(path));
      else await unlink(path);
    }
    await rmdir(directory);
  };
  await removeDirectory(root, rootStat);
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
  const remove = () => removePrivateTree(root);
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
