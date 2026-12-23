import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { PEM_FILE, readBundle } from "./tls-bundle.mjs";
import { writeJson, atomicWrite } from "./atomic.mjs";

const BASE = "https://localhost:8000";
const KEY = "HKCU\\Environment";
const DIR = path.join(os.homedir(), ".config", "magpie");
const ENV_MARKER_FILE = path.join(DIR, "codex-toolbox-env-ok");
const ENV_BACKUP_FILE = path.join(DIR, "codex-toolbox-env.json");

const VALUES = {
  CODEX_API_BASE_URL: BASE + "/backend-api",
  CODEX_CA_CERTIFICATE: PEM_FILE,
  NODE_EXTRA_CA_CERTS: PEM_FILE,
  CODEX_REFRESH_TOKEN_URL_OVERRIDE: BASE + "/oauth/token"
};

// 回环地址不能走系统代理：Codex 要连 https://localhost:8000，模型走 127.0.0.1:3425。
// 只把这些追加进用户已有的 NO_PROXY，不覆盖他原本的条目。
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];
const NO_PROXY = "NO_PROXY";

export function mergeNoProxy(existing) {
  const entries = [];
  const seen = new Set();
  for (const raw of String(existing || "").split(/[,;]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  for (const host of LOCAL_HOSTS) {
    if (!seen.has(host)) {
      entries.push(host);
      seen.add(host);
    }
  }
  return entries.join(",");
}

// 关掉时只在「当前值确实是我们写的回环清单」才删除，用户后来改过就留着。
export function isOurNoProxy(value) {
  const entries = String(value || "")
    .split(/[,;]/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return entries.length > 0 && entries.every((entry) => LOCAL_HOSTS.includes(entry));
}

const NAMES = [...Object.keys(VALUES), NO_PROXY];

function reg(args) {
  try {
    execFileSync("reg", args, { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function regValue(name) {
  try {
    const out = execFileSync("reg", ["query", KEY, "/v", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    });
    const match = out.match(/REG_[A-Z_]+\s+(.+)$/m);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

function isOurs(value) {
  const text = String(value || "");
  return text.includes("localhost:8000") || text.includes("codex-toolbox");
}

function loadEnvBackup() {
  try {
    const value = JSON.parse(fs.readFileSync(ENV_BACKUP_FILE, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid launch env backup");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function saveEnvBackup() {
  const existing = loadEnvBackup();
  if (existing) {
    // 老备份可能没有后加的键（比如 NO_PROXY）：补记当前值，否则关掉时还原不了。
    let changed = false;
    for (const name of NAMES) {
      if (Object.prototype.hasOwnProperty.call(existing, name)) continue;
      existing[name] = regValue(name);
      changed = true;
    }
    if (changed) {
      writeJson(ENV_BACKUP_FILE, existing);
    }
    return;
  }
  const previous = {};
  for (const name of NAMES) previous[name] = regValue(name);
  writeJson(ENV_BACKUP_FILE, previous);
}

function broadcastEnvironmentChange() {
  // 只通知已经在跑的 Explorer 刷新环境块；新进程本来就会从注册表读到 HKCU\Environment。
  // 旧写法用 execFileSync 等 PowerShell 现场 Add-Type 编译 C#（冷启动约 3~5 秒），
  // 把「点注入」的整条链路拖慢到数秒。这里改成后台分离进程、不阻塞、不等待：
  // 广播晚几百毫秒完成对结果没有影响（Codex 本来就要重启才读新变量）。
  const script = "Add-Type -Namespace Win32 -Name EnvBroadcast -MemberDefinition "
    + "'[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'; "
    + "$r=[UIntPtr]::Zero; [void][Win32.EnvBroadcast]::SendMessageTimeout([IntPtr]0xffff,0x1A,[UIntPtr]::Zero,'Environment',2,3000,[ref]$r)";
  try {
    const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: "ignore",
      windowsHide: true,
      detached: true
    });
    child.on("error", () => {});
    if (typeof child.unref === "function") child.unref();
  } catch {}
}

export function setLaunchEnv() {
  const bundle = readBundle();
  if (!bundle) return false;
  try {
    fs.mkdirSync(path.dirname(PEM_FILE), { recursive: true });
    fs.writeFileSync(PEM_FILE, bundle.cert, "utf8");
  } catch {
    return false;
  }
  saveEnvBackup();
  let ok = true;
  const values = { ...VALUES, [NO_PROXY]: mergeNoProxy(regValue(NO_PROXY)) };
  for (const [name, value] of Object.entries(values)) {
    if (!reg(["add", KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f"])) ok = false;
  }
  if (ok) atomicWrite(ENV_MARKER_FILE, "ok");
  broadcastEnvironmentChange();
  return ok;
}

export function clearLaunchEnv() {
  const previous = loadEnvBackup();
  const failed = [];
  for (const name of NAMES) {
    const saved = previous && Object.prototype.hasOwnProperty.call(previous, name) ? previous[name] : null;
    if (saved !== null && saved !== undefined) {
      if (!reg(["add", KEY, "/v", name, "/t", "REG_SZ", "/d", saved, "/f"])) failed.push(name);
      continue;
    }
    if (isOurs(regValue(name)) || (name === NO_PROXY && isOurNoProxy(regValue(name)))) {
      if (!reg(["delete", KEY, "/v", name, "/f"])) failed.push(name);
    }
  }
  try { fs.unlinkSync(ENV_MARKER_FILE); } catch {}
  // 备份文件是用户原始值的唯一副本：只要还有一项没还原成功就必须留着，
  // 否则「关一次」就把用户原来的环境变量永久抹掉了（reg 写失败在组策略下很常见）。
  if (failed.length === 0) {
    try { fs.unlinkSync(ENV_BACKUP_FILE); } catch {}
  }
  broadcastEnvironmentChange();
  if (failed.length) throw new Error("无法还原环境变量：" + failed.join(", ") + "（备份已保留）");
  return true;
}

export function launchEnvStatus() {
  return { active: fs.existsSync(ENV_MARKER_FILE), hasBackup: fs.existsSync(ENV_BACKUP_FILE), pem: PEM_FILE };
}

export function launchEnvHealthy() {
  if (!fs.existsSync(ENV_MARKER_FILE) || !fs.existsSync(PEM_FILE)) return false;
  const proxies = String(regValue(NO_PROXY) || "").toLowerCase().split(/[,;]/).map((entry) => entry.trim());
  return Object.entries(VALUES).every(([name, value]) => regValue(name) === value) &&
    LOCAL_HOSTS.every((host) => proxies.includes(host));
}
