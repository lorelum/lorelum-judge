import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isModelPortError, ModelPortError } from "../src/model.js";

test("recognizes a model-port error created by another loaded runtime copy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "model-port-error-"));
  try {
    // Loading an actual file copy gives Bun a distinct module and constructor.
    const path = join(directory, "model.ts");
    await copyFile(new URL("../src/model.ts", import.meta.url), path);
    const { ModelPortError: Other }: { ModelPortError: typeof ModelPortError } = await import(
      pathToFileURL(path).href
    );
    expect(Other).not.toBe(ModelPortError);
    const thrown: unknown = new Other("http_error", "the model endpoint returned HTTP 429", 429);
    if (!isModelPortError(thrown))
      throw new Error("lost the provider failure at the package boundary");
    expect(thrown.code).toBe("http_error");
    expect(thrown.httpStatus).toBe(429);
    expect(isModelPortError(Object.assign(new Error("other error"), { code: "http_error" }))).toBe(
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
