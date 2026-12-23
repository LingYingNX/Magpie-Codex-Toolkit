import { startCompat, compatStatus } from "./chatgpt-compat.mjs";
import { DAEMON_PORT, writeDaemonHeartbeat } from "./daemon-lifecycle.mjs";

const status = await startCompat();
if (!status.running) {
  console.error("codex-toolbox-compat:", status.lastError || "failed to listen");
  process.exit(1);
}
// 心跳带上本进程 PID、脚本路径和创建时间，状态查询无需每次启动 PowerShell。
writeDaemonHeartbeat();
// 退出后由心跳自然过期，避免旧进程删除已由 successor 原子替换的文件。
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {
  if (!compatStatus().running) return;
  try { writeDaemonHeartbeat(); } catch {}
}, 5000);
console.log(`codex-toolbox-compat: https://localhost:${DAEMON_PORT}/backend-api/`);
