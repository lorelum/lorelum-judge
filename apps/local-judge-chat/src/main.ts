import { resolve } from "node:path";
import { createWorkspaceServer } from "./server.js";
import { ChatSession } from "./session.js";

const { LORELUM_MODEL_ENDPOINT, LORELUM_MODEL_NAME, LORELUM_MODEL_API_KEY } = process.env;
const port = Number(process.env.LORELUM_WORKSPACE_PORT ?? 0);
if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
  throw new Error("Invalid LORELUM_WORKSPACE_PORT");

const session = new ChatSession({
  ...(LORELUM_MODEL_ENDPOINT ? { endpoint: LORELUM_MODEL_ENDPOINT } : {}),
  ...(LORELUM_MODEL_NAME ? { model: LORELUM_MODEL_NAME } : {}),
  ...(LORELUM_MODEL_API_KEY ? { apiKey: LORELUM_MODEL_API_KEY } : {}),
});
const server = createWorkspaceServer({
  session,
  port,
  staticDirectory: resolve(import.meta.dir, "../dist"),
});
console.log(`Local Judge chat: ${server.url}`);
