import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createReviewTraceStore } from "./review-trace-store.js";
import { createWorkspaceServer } from "./server.js";
import { SessionRouter } from "./session.js";

const endpoint = process.env.LORELUM_MODEL_ENDPOINT;
const model = process.env.LORELUM_MODEL_NAME;
if (!!endpoint !== !!model)
  throw new Error("LORELUM_MODEL_ENDPOINT and LORELUM_MODEL_NAME must both be set");
const port =
  process.env.LORELUM_WORKSPACE_PORT === undefined ? 0 : Number(process.env.LORELUM_WORKSPACE_PORT);
if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
  throw new Error("Invalid LORELUM_WORKSPACE_PORT");
const githubAuth =
  process.env.LORELUM_GITHUB_ANONYMOUS === "1"
    ? undefined
    : spawnSync("gh", ["auth", "token", "--hostname", "github.com"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
        windowsHide: true,
      });
const githubToken = githubAuth?.status === 0 ? githubAuth.stdout.trim() : undefined;
const traceStore = createReviewTraceStore();
const session = new SessionRouter({
  writeReviewTrace: traceStore.write,
  ...(githubToken ? { githubToken } : {}),
  ...(endpoint && model
    ? {
        configuredModel: {
          endpoint,
          config: { model },
          ...(process.env.LORELUM_MODEL_API_KEY === undefined
            ? {}
            : { apiKey: process.env.LORELUM_MODEL_API_KEY }),
        },
      }
    : {}),
});
if (endpoint && model) {
  const selected = await session.execute({ action: "model.configured", payload: {} });
  if (!selected.ok) throw new Error("Could not select the host-configured model at startup");
}
const server = createWorkspaceServer({
  readReviewTrace: (id) => session.safeReviewTrace(traceStore.read(id)),
  session,
  staticDirectory: resolve(import.meta.dir, "../dist"),
  port,
});
console.log(`Local workspace: ${server.url}`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    server.stop();
    try {
      await session.close();
    } catch {
      console.error("Could not clean up the local workspace session");
      process.exitCode = 1;
    }
  });
