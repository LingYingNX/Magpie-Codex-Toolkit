import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startCompat } from "./chatgpt-compat.mjs";

const HEARTBEAT = path.join(os.homedir(), ".config", "magpie", "codex-toolbox-compat.heartbeat");
const status = await startCompat();
if (!status.running) {
  console.error("codex-toolbox-compat:", status.lastError || "failed to listen");
  process.exit(1);
}
fs.mkdirSync(path.dirname(HEARTBEAT), { recursive: true });
// 心跳带上本进程 PID：端口占用者用 netstat 拿 PID 与它比对即可，
// 不必每次启动 PowerShell 读命令行（单次 ~2.2s，会把面板状态查询拖慢）。
const writeHeartbeat = () => fs.writeFileSync(HEARTBEAT,
  JSON.stringify({ at: Date.now(), pid: process.pid }), "utf8");
writeHeartbeat();
const cleanup = () => { try { fs.unlinkSync(HEARTBEAT); } catch {} };
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
setInterval(() => {
  try { writeHeartbeat(); } catch {}
}, 5000);
console.log("codex-toolbox-compat: https://localhost:8000/backend-api/");
