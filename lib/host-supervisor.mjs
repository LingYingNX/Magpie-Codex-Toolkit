import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

export const POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows",
  "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Match the actual launch command, including the full script path. A similarly
// named script in another checkout, or a command mentioning it, is not ours.
export function hostCommandPattern(exe, args) {
  const basename = path.win32.basename(exe);
  const executable = escapeRegex(basename) + (path.win32.extname(basename) ? "" : "(?:[.]exe)?");
  const first = '(?:"(?:[^"]*[\\\\/])?' + executable + '"|(?:[^"\\s]*[\\\\/])?' + executable + ")";
  const argumentsPattern = args.map((arg) => {
    const escaped = escapeRegex(arg).replace(/\\\\|\//g, "[\\\\/]");
    return /\s/.test(arg) ? '"' + escaped + '"' : '(?:"' + escaped + '"|' + escaped + ")";
  });
  return "^\\s*" + [first, ...argumentsPattern].join("\\s+") + "\\s*$";
}

function psLiteral(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function runPowerShell(script) {
  execFileSync(POWERSHELL, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
    { windowsHide: true, stdio: "ignore", timeout: 15000 });
}

function killMatching(pattern) {
  runPowerShell("$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Where-Object { " +
    "$_.ProcessId -ne $PID -and $_.CommandLine -match " + psLiteral(pattern) +
    " } | ForEach-Object { $candidate=$_; $id=$candidate.ProcessId; " +
    "$current=Get-CimInstance Win32_Process -Filter ('ProcessId='+$id); " +
    "if ($current -and $current.CreationDate -eq $candidate.CreationDate -and " +
    "$current.CommandLine -match " + psLiteral(pattern) + ") { " +
    "try { Stop-Process -Id $id -Force -ErrorAction Stop } " +
    "catch { if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw } } } }");
}

export function unregisterOwnedTask(name, patterns) {
  runPowerShell("$ErrorActionPreference='Stop'; Get-ScheduledTask -TaskName " + psLiteral(name) +
    " -ErrorAction SilentlyContinue | ForEach-Object { $task=$_; foreach ($action in $task.Actions) { " +
    "$exe=[string]$action.Execute; if ($exe -match '\\s' -and $exe -notmatch '^\"') { $exe='\"'+$exe+'\"' }; " +
    "$command=$exe+' '+[string]$action.Arguments; if (" +
    patterns.map((pattern) => "$command -match " + psLiteral(pattern)).join(" -or ") +
    ") { $task | Unregister-ScheduledTask -Confirm:$false; break } } }");
}

function killTree(pid) {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore", timeout: 15000 });
  } catch (error) {
    try { process.kill(pid, 0); }
    catch (probeError) { if (probeError.code === "ESRCH") return; }
    throw error;
  }
}

function errorMessage(error) {
  return String(error?.message || error);
}

export function createProcessSupervisor(spec, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const killTreeImpl = options.killTreeImpl || killTree;
  const killMatchImpl = options.killMatchImpl || killMatching;
  const now = options.now || Date.now;
  const pattern = hostCommandPattern(spec.exe, spec.args);
  let child = null;
  let phase = "stopped";
  let lastError = null;
  let startedAt = 0;
  let retryAt = 0;
  let failures = 0;
  let timer = null;
  let cleaned = false;
  let pendingStop = false;

  function running() {
    return !!child?.pid && child.exitCode === null && child.signalCode === null && child.killed !== true;
  }

  function fail(error) {
    lastError = errorMessage(error);
    failures++;
    retryAt = now() + Math.min(120000, 1000 * 2 ** Math.min(failures - 1, 7));
    phase = "error";
  }

  function status() {
    return { running: running(), pid: running() ? child.pid : null, phase, lastError, pendingStop,
      startedAt: child ? startedAt : null, retryAt: retryAt || null };
  }

  function cleanOrphans() {
    if (cleaned || child) return;
    try {
      killMatchImpl(pattern);
      cleaned = true;
    } catch (error) {
      fail(error);
      throw error;
    }
  }

  function start({ force = false } = {}) {
    if (child || (!force && now() < retryAt)) return child;
    if (force) {
      failures = 0;
      retryAt = 0;
    }
    startedAt = now();
    phase = "starting";
    if (!fs.existsSync(spec.script)) {
      const error = new Error("找不到 " + spec.label + " 宿主脚本：" + spec.script);
      fail(error);
      throw error;
    }
    cleanOrphans();
    pendingStop = false;
    try {
      const spawned = spawnImpl(spec.exe, spec.args, {
        cwd: spec.cwd, env: { ...process.env, ...options.env, ...spec.spawnEnv?.() }, windowsHide: true, stdio: "ignore"
      });
      child = spawned;
      const ended = (error) => {
        if (child !== spawned) return;
        if (now() - startedAt >= 60000) failures = 0;
        child = null;
        if (error) fail(error);
        else phase = "stopped";
      };
      spawned.on?.("spawn", () => {
        if (child !== spawned) return;
        phase = "running";
        lastError = null;
        retryAt = 0;
      });
      spawned.on?.("error", (error) => ended(error));
      spawned.on?.("exit", (code, signal) => ended(
        code === 0 && spec.expectedExit?.() ? null : "宿主退出：" + (signal || code)));
      // A child with an assigned pid was created successfully, but may still
      // be waiting for CDP; the adapters supply readiness separately.
      if (running()) {
        phase = "running";
        lastError = null;
        retryAt = 0;
      }
      return child;
    } catch (error) {
      child = null;
      fail(error);
      throw error;
    }
  }

  function stop({ orphans = false, resetFailures = true } = {}) {
    phase = "stopping";
    try {
      if (running()) killTreeImpl(child.pid);
      else if (orphans && !child && !cleaned) {
        killMatchImpl(pattern);
        cleaned = true;
      }
      child = null;
      phase = "stopped";
      pendingStop = false;
      lastError = null;
      if (resetFailures) failures = 0;
      retryAt = 0;
    } catch (error) {
      pendingStop = true;
      fail(error);
      throw error;
    }
  }

  function ensure(desired) {
    if (desired) {
      if (now() < retryAt) return child;
      return start();
    }
    if ((child || pendingStop) && now() >= retryAt) stop({ orphans: true });
    return null;
  }

  function startWatchdog(tick, intervalMs) {
    if (timer) return;
    timer = setInterval(() => {
      try { tick(); } catch (error) { fail(error); }
    }, intervalMs);
    timer.unref?.();
  }

  function stopWatchdog() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { pattern, start, stop, status, ensure, cleanOrphans, fail, startWatchdog, stopWatchdog };
}
