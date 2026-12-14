import { resolve } from "node:path";
import { startWorkspaceServer } from "./server/http.js";

const argv = process.argv.slice(2);
let port = 4173;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--port") {
    const parsed = Number(argv[++i]);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) port = parsed;
  }
}

const staticDir = resolve(import.meta.dir, "../dist/web");
const server = startWorkspaceServer({ port, staticDir });

console.log(`Lorelum Judge 本地工作区已启动：${server.url}`);
console.log("仅监听本机 127.0.0.1；模型密钥与 GitHub Token 仅驻留进程内存。按 Ctrl+C 停止。");

process.on("SIGINT", () => {
  server.stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  server.stop();
  process.exit(0);
});
