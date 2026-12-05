import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { hiddenCommand } from "./hidden-command.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(HERE, "..", "index.mjs");
const TASK_NAME = "codex-toolbox-ui";

const execFileAsync = promisify(execFile);

function configuredPort() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8"));
    const value = Number(pkg?.magpie?.options?.port ?? pkg?.magpie?.page?.service?.port);
    if (Number.isFinite(value) && value > 0 && value < 65536) return Math.round(value);
  } catch {}
  return 4399;
}

export const PANEL_PORT = configuredPort();

// 一律用异步 execFile：这个模块会被 magpie 的插件宿主调用，宿主用 stdin/stdout
// 跟 magpie 走 JSON-RPC，任何同步子进程（PowerShell 可达 8 秒）都会把协议卡住，
// magpie 判定宿主无响应就重启它（实测 5~8 秒一次、面板端口来回易主）。
async function task(args) {
  try {
    await execFileAsync("schtasks", args, { windowsHide: true, timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

export async function portAlive(port = PANEL_PORT) {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

// 命令行里的中文路径交给 JS 匹配：PS 5.1 下把中文常量写进 -match 会被编码改写成别的字节。
const OUR_ENTRY_HINTS = /codex-toolbox|codex工具箱|page-codex-toolbox/i;
// magpie 的插件宿主命令行里同样带着本插件的 index.mjs（它是被加载的模块），必须排除。
const HOST_HINTS = /plugin-host/i;

async function stalePanelProcesses() {
  try {
    const script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::UTF8; "
      + "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'index\\.mjs' } "
      + "| ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }";
    const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000
    });
    return String(stdout || "")
      .split(/\r?\n/)
      .map((line) => {
        const tab = line.indexOf("\t");
        if (tab <= 0) return null;
        const pid = Number(line.slice(0, tab).trim());
        const commandLine = line.slice(tab + 1);
        if (!Number.isInteger(pid) || pid <= 0) return null;
        if (!OUR_ENTRY_HINTS.test(commandLine)) return null;
        if (HOST_HINTS.test(commandLine)) return null; // magpie 自己的宿主，不能杀
        return { pid, commandLine };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 清掉旧版本/旧安装留下的面板常驻进程：只杀命令行指向本插件（ASCII 名或中文名）、
 * 在跑 index.mjs、且不是 magpie 插件宿主的进程。dryRun 只返回命中的 pid。
 */
export async function evictStalePanelProcesses(options = {}) {
  const own = process.pid;
  const matches = await stalePanelProcesses();
  const targets = matches.map((item) => item.pid).filter((pid) => pid !== own);
  if (options.dryRun) return { killed: [], matched: targets, detail: matches };
  const killed = [];
  for (const pid of targets) {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/F", "/T"], { windowsHide: true, timeout: 8000 });
      killed.push(pid);
    } catch {}
  }
  return { killed, matched: targets, detail: matches };
}

/**
 * 保证面板进程在跑。面板必须活在**独立进程**里：实测让 magpie 的插件宿主自己 bind
 * 这个端口，会让宿主反复重启、端口来回易主。这里用计划任务起独立进程；
 * 「卸载插件后进程还在」由面板进程自己的自检退出解决（index.mjs 的 watchUninstall）。
 */
// 宿主可能每几秒就重启一次（本机装了几十个插件，有插件在启动时报错就会拖着重启）。
// 每次 server() 都去 evict + /Run，会把健康运行的面板杀掉再造一个，端口来回易主。
// 所以：端口活着就什么都不做；真需要动手时也只允许每 15 秒一次。
let lastEnsureAt = 0;

export async function ensureUiService() {
  if (await portAlive()) return { task: TASK_NAME, reused: true, port: PANEL_PORT };
  const now = Date.now();
  if (now - lastEnsureAt < 15000) return { task: TASK_NAME, reused: false, port: PANEL_PORT, skipped: true };
  lastEnsureAt = now;
  await evictStalePanelProcesses();
  if (await portAlive()) return { task: TASK_NAME, reused: true, port: PANEL_PORT };
  const command = hiddenCommand(ENTRY);
  await task(["/Create", "/TN", TASK_NAME, "/TR", command, "/SC", "ONLOGON", "/F"]);
  await task(["/Run", "/TN", TASK_NAME]);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (await portAlive()) break;
  }
  return { task: TASK_NAME, reused: await portAlive(), port: PANEL_PORT };
}

/** 卸载任务（面板进程自检退出时顺手清掉，避免下次登录又被拉起来）。 */
export function removeUiServiceTask() {
  try {
    execFileSync("schtasks", ["/Delete", "/TN", TASK_NAME, "/F"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function uiServiceStatus() {
  const query = (() => {
    try {
      return execFileSync("schtasks", ["/Query", "/TN", TASK_NAME, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    } catch { return ""; }
  })();
  return { task: TASK_NAME, present: query.includes(TASK_NAME), port: PANEL_PORT, entry: ENTRY };
}