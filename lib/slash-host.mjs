import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const WINDOWS = process.env.SystemRoot || "C:\\Windows";
const POWERSHELL = path.join(WINDOWS, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

// 斜杠技能：把本地 Skills 并入 Codex 的 `/` 命令菜单（移植自 SkillBox 的 slash 宿主）。
// 与皮肤 / 任务仪表盘同样是「等 9229 CDP → 附着 → 注入载荷」的常驻宿主，区别是
// 开关状态用标记文件表达，宿主自己读并写回状态文件：
//   enabled 存在 = 开关开；disabled 存在 = 卸载载荷；refresh = 重新注入一次。
// 面板在关闭时等状态文件变成 disabled 再收尸，保证菜单项真的从页面里撤掉。

export function slashDir(env = process.env) {
  const base = env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), ".config", "magpie");
  return path.join(base, "codex-toolbox-slash");
}

function flags(env) {
  const dir = slashDir(env);
  return {
    dir,
    enabled: path.join(dir, "enabled"),
    disabled: path.join(dir, "disabled"),
    refresh: path.join(dir, "refresh"),
    status: path.join(dir, "status.json"),
    log: path.join(dir, "slash-host.log")
  };
}

function safeExists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}

function readStatusFile(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

// PowerShell 的 "o" 格式带 7 位小数秒，Date.parse 只保证 3 位；截到 3 位再解析。
export function statusTime(value) {
  const text = String(value || "").replace(/(\.\d{3})\d+/, "$1");
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : 0;
}

// 全新安装没有标记 = 关；开关状态以 enabled 标记为准。
export function slashStatus(env = process.env) {
  const f = flags(env);
  const host = readStatusFile(f.status);
  return {
    enabled: safeExists(f.enabled) && !safeExists(f.disabled),
    dir: f.dir,
    script: path.join(PLUGIN_ROOT, "hosts", "slash", "slash-host.ps1"),
    payload: path.join(HERE, "slash-skills.js"),
    host: host && typeof host === "object" ? host : null
  };
}

// 开 = 写 enabled、删 disabled、留 refresh；关 = 删 enabled、写 disabled、删 refresh。
export function setSlashEnabled(enabled, env = process.env) {
  const f = flags(env);
  fs.mkdirSync(f.dir, { recursive: true });
  if (enabled) {
    fs.writeFileSync(f.enabled, "", "utf8");
    try { fs.unlinkSync(f.disabled); } catch {}
    fs.writeFileSync(f.refresh, "", "utf8");
  } else {
    try { fs.unlinkSync(f.enabled); } catch {}
    fs.writeFileSync(f.disabled, "", "utf8");
    try { fs.unlinkSync(f.refresh); } catch {}
  }
  return slashStatus(env);
}

export function createSlashHost(options = {}) {
  const env = options.env || process.env;
  const spawnImpl = options.spawnImpl || spawn;
  const delay = options.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const uninstallTimeoutMs = Number(options.uninstallTimeoutMs) || 6000;
  const killTreeImpl = options.killTreeImpl || ((pid) => {
    try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch {}
  });
  // 只清本插件目录下的 slash-host.ps1；SkillBox 的宿主在 %LOCALAPPDATA%\SkillBox\codex-slash，路径不同。
  const matchPattern = options.matchPattern || "hosts[\\\\/]slash[\\\\/]slash-host[.]ps1";
  const killMatchImpl = options.killMatchImpl || ((pattern) => {
    const script =
      "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match '" +
      pattern + "' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }";
    try {
      execFileSync(POWERSHELL, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, stdio: "ignore" });
    } catch {}
  });

  let child = null;
  let lastError = null;
  let timer = null;

  function scriptPath() {
    return path.join(PLUGIN_ROOT, "hosts", "slash", "slash-host.ps1");
  }

  function alive() {
    return !!child && child.exitCode === null && child.signalCode === null && child.killed !== true;
  }

  function spawnHost() {
    const script = scriptPath();
    if (!safeExists(script)) throw new Error("找不到 斜杠技能 宿主脚本：" + script);
    const exe = env.SLASH_POWERSHELL || POWERSHELL;
    let spawned;
    try {
      spawned = spawnImpl(exe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script], {
        cwd: path.dirname(script),
        windowsHide: true,
        stdio: "ignore"
      });
    } catch (error) {
      throw new Error("启动 斜杠技能 宿主失败：" + String((error && error.message) || error));
    }
    if (spawned && typeof spawned.on === "function") {
      spawned.on("error", (error) => {
        lastError = String((error && error.message) || error);
        if (child === spawned) child = null;
      });
      spawned.on("exit", () => { if (child === spawned) child = null; });
    }
    child = spawned;
    lastError = null;
    return spawned;
  }

  function kill() {
    const running = child;
    child = null;
    if (running && running.pid) {
      killTreeImpl(running.pid);
      return;
    }
    // 没有自己拉起的子进程（插件重装后旧宿主仍在）才走命令行匹配：
    // 这条要起一次同步 PowerShell，别在每次开关上都付这个代价。
    killMatchImpl(matchPattern);
  }

  function statusNow() {
    return {
      ...slashStatus(env),
      running: alive(),
      pid: child && child.pid ? child.pid : null,
      lastError
    };
  }

  function reconcile() {
    const status = slashStatus(env);
    kill();
    if (status.enabled) {
      try { spawnHost(); } catch (error) { lastError = String((error && error.message) || error); }
    }
    return statusNow();
  }

  function ensure() {
    if (!slashStatus(env).enabled) return statusNow();
    if (!alive()) {
      try { spawnHost(); } catch (error) { lastError = String((error && error.message) || error); }
    }
    return statusNow();
  }

  function startWatchdog(intervalMs = 20000) {
    if (timer) return;
    timer = setInterval(() => { try { ensure(); } catch {} }, intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  function stopWatchdog() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  // 关闭：先让宿主自己卸载载荷（它看到 disabled 会 uninstall），等状态文件确认，
  // 再收尸。不这样等的话，宿主被直接杀掉，页面里的 Array.prototype.filter 包装
  // 会留到下次整页加载，菜单里仍然能看到技能项。
  // 开关先于等待写盘：宿主状态文件由上一个宿主进程写成，先记下时间戳，只认这之后
  // 的新写入，避免「上次关闭留下的 disabled 状态」被当成这次卸载完成。
  async function set(enabled) {
    setSlashEnabled(enabled, env);
    if (enabled) {
      ensure();
      // 与另外两个宿主一致：宿主起不来（缺脚本、启动失败）就把开关回弹为关，
      // 否则面板会显示「开」而实际什么都没发生。
      if (lastError && !alive()) setSlashEnabled(false, env);
      return statusNow();
    }
    const f = flags(env);
    const startedAt = Date.now();
    // 宿主不在跑也要拉一次：它看到 disabled 会先把页面里的载荷卸载掉再退出。
    // 否则宿主崩过之后关开关，菜单项会一直留到下次整页加载。
    if (!alive()) {
      try { spawnHost(); } catch (error) { lastError = String((error && error.message) || error); }
    }
    if (alive()) {
      const deadline = startedAt + uninstallTimeoutMs;
      while (Date.now() < deadline) {
        const status = readStatusFile(f.status);
        const at = status ? statusTime(status.at) : 0;
        if (status && status.state === "disabled" && at >= startedAt - 1000) break;
        if (!alive()) break;
        await delay(250);
      }
    }
    kill();
    return statusNow();
  }

  return { set, ensure, reconcile, kill, status: statusNow, startWatchdog, stopWatchdog };
}

const defaultHost = createSlashHost();
export const slashHostStatus = () => defaultHost.status();
export const setSlashHost = (enabled) => defaultHost.set(enabled);
export const reconcileSlashHost = () => defaultHost.reconcile();
export const startSlashWatchdog = (intervalMs) => defaultHost.startWatchdog(intervalMs);
