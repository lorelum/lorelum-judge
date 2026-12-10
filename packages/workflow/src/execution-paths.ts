import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const loneSurrogate = /[\uD800-\uDFFF]/u;

export function safePath(path: string, dot = false): boolean {
  if (dot && path === ".") return true;
  return (
    !!path &&
    !isAbsolute(path) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !/[\r\n]/.test(path) &&
    !loneSurrogate.test(path) &&
    Buffer.byteLength(path) < 4096 &&
    !path
      .split("/")
      .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  );
}

export async function checkedPath(
  root: string,
  path: string,
  allowMissing: boolean,
): Promise<string> {
  if (!safePath(path)) throw new Error("Invalid action path");
  const parts = path.split("/");
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    try {
      const entry = await lstat(current);
      if (
        entry.isSymbolicLink() ||
        (i === parts.length - 1 ? !entry.isFile() : !entry.isDirectory())
      )
        throw new Error("Unsupported path type");
    } catch (error) {
      if (
        allowMissing &&
        i === parts.length - 1 &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        break;
      throw error;
    }
  }
  if ((await realpath(root)) !== root) throw new Error("Snapshot root changed");
  return current;
}
