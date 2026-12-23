import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { hiddenCommand } from "./hidden-command.mjs";
import { atomicWrite } from "./atomic.mjs";

export const DAEMON_PORT = 8000;
export const DAEMON_HEARTBEAT = path.join(os.homedir(), ".config", "magpie", "codex-toolbox-compat.heartbeat");
const TASK_NAME = "codex-toolbox-compat";
export const DAEMON_SCRIPT = fileURLToPath(new URL("./compat-daemon.mjs", import.meta.url));
const POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const HEARTBEAT_TTL = 20000;

export function parseHeartbeat(raw, now = Date.now()) {
  let at = NaN;
  let pid = null;
  let script;
  let createdAt;
  try {
    const text = String(raw ?? "").trim();
    if (text) {
      const value = JSON.parse(text);
      if (typeof value === "number") at = value; // 旧版只写时间戳
      else if (value && typeof value === "object") {
        const parsedPid = Number(value.pid);
        if (value.pid == null || (Number.isSafeInteger(parsedPid) && parsedPid > 0)) {
          at = Number(value.at);
          pid = value.pid == null ? null : parsedPid;
          script = value.script;
          createdAt = value.createdAt;
        }
      }
    }
  } catch {}
  return {
    alive: Number.isFinite(at) && at > 0 && now >= at && now - at < HEARTBEAT_TTL,
    pid,
    ...(script !== undefined ? { script } : {}),
    ...(createdAt !== undefined ? { createdAt } : {})
  };
}

function readHeartbeat() {
  try { return fs.readFileSync(DAEMON_HEARTBEAT, "utf8"); } catch { return null; }
}

let heartbeatCreatedAt;
export function writeDaemonHeartbeat() {
  if (heartbeatCreatedAt === undefined) heartbeatCreatedAt = processOwner(process.pid).createdAt || null;
  atomicWrite(DAEMON_HEARTBEAT, JSON.stringify({
    at: Date.now(), pid: process.pid, script: DAEMON_SCRIPT, createdAt: heartbeatCreatedAt
  }));
}

export function isOurDaemonPid(pid, hb = parseHeartbeat(readHeartbeat())) {
  return Boolean(pid && hb?.alive && hb.pid === pid);
}

export function isCompatDaemonOwner(owner) {
  return /(?:^|[\\/\s"]+)compat-daemon\.mjs(?:$|[\s"])/i.test(String(owner?.commandLine || ""));
}

function isCurrentScript(candidate) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return false;
  const normalized = path.normalize(candidate);
  return process.platform === "win32"
    ? normalized.toLowerCase() === DAEMON_SCRIPT.toLowerCase()
    : normalized === DAEMON_SCRIPT;
}

function commandArguments(commandLine) {
  return (String(commandLine || "").match(/"[^"]*"|[^\s"]+/g) || []).map((arg) => arg.replace(/^"|"$/g, ""));
}

function isCurrentDaemonOwner(owner, pid) {
  if (owner?.pid !== pid) return false;
  const args = commandArguments(owner.commandLine);
  return isCurrentScript(args[1]) || (args[1] === "run" && isCurrentScript(args[2]));
}

function sameInstance(first, second) {
  return first.pid === second.pid && (!first.createdAt || !second.createdAt || first.createdAt === second.createdAt);
}

function heartbeatMatches(heartbeat, pid, createdAt) {
  return heartbeat.alive && (heartbeat.pid === null || heartbeat.pid === pid) &&
    (heartbeat.script === undefined || isCurrentScript(heartbeat.script)) &&
    (!heartbeat.createdAt || !createdAt || heartbeat.createdAt === createdAt);
}

export function parseListeningPids(output, port) {
  const pids = new Set();
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = line.trim().match(/^TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)$/i);
    if (match && match[1].endsWith(":" + Number(port))) pids.add(Number(match[2]));
  }
  return [...pids];
}

function listeningPids(port) {
  try {
    const output = execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true, timeout: 8000 });
    return parseListeningPids(output, port);
  } catch { return null; } // 无法确认端口时，禁止启动或强杀
}

function processOwner(pid) {
  try {
    const script = [
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::UTF8; $ErrorActionPreference='Stop'",
      `$process=Get-Process -Id ${pid}; $null=$process.Handle`,
      '$created=$process.StartTime.ToUniversalTime().Ticks.ToString()',
      `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
      "if($p -and !$process.HasExited){ @{pid=$p.ProcessId; image=$p.Name; commandLine=$p.CommandLine; createdAt=$created} | ConvertTo-Json -Compress }"
    ].join("; ");
    const stdout = execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", windowsHide: true, timeout: 5000
    });
    return JSON.parse(stdout);
  } catch {}
  return { pid, image: "", commandLine: "", createdAt: null };
}

export function portOwner(port) {
  const pid = listeningPids(port)?.[0];
  return pid ? processOwner(pid) : null;
}

export function portBusy(port = DAEMON_PORT, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(500, () => done(true));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

function runTask(args) {
  try {
    execFileSync("schtasks", args, { stdio: "ignore", windowsHide: true, timeout: 8000 });
    return { ok: true };
  } catch { return { ok: false }; }
}

function taskOwnership() {
  // 任务名是全局的，其他 checkout 也可能注册了同名任务。
  try {
    const script = [
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::UTF8; $ErrorActionPreference='Stop'",
      `$task=Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -eq '${TASK_NAME}' }`,
      "if($task){ $task.Actions.Arguments | ConvertTo-Json -Compress } else { 'missing' }"
    ].join("; ");
    const output = execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", windowsHide: true, timeout: 5000
    }).trim();
    if (output === "missing") return "missing";
    const args = JSON.parse(output);
    return typeof args === "string" && isCurrentScript(commandArguments(args)[2]) ? "ours" : "foreign";
  } catch { return "unknown"; }
}

function kill(pid, owner) {
  // 获取进程句柄后核对创建时间，避免 taskkill 仅按 PID 寻址时命中复用 PID。
  if (!/^\d+$/.test(owner?.createdAt || "")) return false;
  try {
    const script = [
      "$ErrorActionPreference='Stop'",
      `$p=Get-Process -Id ${pid}; $null=$p.Handle`,
      `if($p.StartTime.ToUniversalTime().Ticks.ToString() -ne '${owner.createdAt}' -or $p.HasExited){ exit 1 }`,
      "$p.Kill()"
    ].join("; ");
    execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return true;
  } catch { return false; }
}

// 控制器只通过这些操作观察和管理系统，状态查询不依赖注入开关。
export function createDaemonLifecycle(operations = {}) {
  const ops = {
    readHeartbeat, listeningPids, processOwner, runTask, taskOwnership, kill,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    command: () => hiddenCommand(DAEMON_SCRIPT),
    ...operations
  };
  const startTimeout = 8000;
  const stopTimeout = 2000;
  let lastError = null;
  let pending = Promise.resolve();

  function inspect(port = DAEMON_PORT) {
    const pids = ops.listeningPids(port);
    const raw = ops.readHeartbeat();
    const heartbeat = parseHeartbeat(raw, ops.now());
    const pid = pids?.length === 1 ? pids[0] : null;
    const matchingHeartbeat = isOurDaemonPid(pid, heartbeat) && isCurrentScript(heartbeat.script);
    // 旧心跳缺少脚本路径，需要真实命令行兜底；只认当前 checkout。
    const owner = pid && !matchingHeartbeat ? ops.processOwner(pid) : null;
    // CIM 查询较慢，确认查询期间监听者没有发生变化。
    const verifiedPids = owner ? ops.listeningPids(port) : pids;
    const unchanged = !owner || (verifiedPids?.length === 1 && verifiedPids[0] === pid);
    const listening = Boolean(pid && unchanged && (matchingHeartbeat || isCurrentDaemonOwner(owner, pid)));
    const createdAt = owner?.createdAt || (matchingHeartbeat ? heartbeat.createdAt : null) || null;
    const running = listening && heartbeatMatches(heartbeat, pid, createdAt);
    return {
      running, listening, pid, createdAt, port, task: TASK_NAME, taskPresent: raw !== null,
      state: pids === null || !unchanged ? "unknown" : !pids.length ? "idle" : !listening ? "conflict" : running ? "healthy" : "unhealthy"
    };
  }

  function finish(snapshot, error = null, extra = {}) {
    lastError = error;
    return { ...snapshot, ...extra, lastError };
  }

  function unavailable(snapshot) {
    if (snapshot.state === "unknown") return "cannot confirm compat daemon port " + DAEMON_PORT;
    if (snapshot.state === "conflict") return "compat daemon port " + DAEMON_PORT + " occupied by an unconfirmed process";
    return null;
  }

  async function waitWhile(snapshot, condition, timeout) {
    const deadline = ops.now() + timeout;
    while (condition(snapshot) && ops.now() < deadline) {
      await ops.sleep(Math.min(200, deadline - ops.now()));
      snapshot = inspect();
    }
    return snapshot;
  }

  function killConfirmed(target, onlyUnhealthy = false) {
    const { pid } = target;
    if (!target.createdAt) return false;
    const before = inspect();
    if (!before.listening || !sameInstance(before, target) || (onlyUnhealthy && before.running)) return false;
    // 强杀前查询当前绝对脚本路径及创建时间，防止 PID 被系统复用。
    const owner = ops.processOwner(pid);
    if (!isCurrentDaemonOwner(owner, pid) || !owner.createdAt || owner.createdAt !== target.createdAt) return false;
    const pids = ops.listeningPids(DAEMON_PORT);
    if (pids?.length !== 1 || pids[0] !== pid) return false;
    const heartbeat = parseHeartbeat(ops.readHeartbeat(), ops.now());
    if (onlyUnhealthy && heartbeatMatches(heartbeat, pid, owner.createdAt)) return false;
    return ops.kill(pid, owner);
  }

  async function ensure() {
    let snapshot = inspect();
    if (snapshot.running) return finish(snapshot, null, { reused: true });
    if (unavailable(snapshot)) return finish(snapshot, unavailable(snapshot), { reused: false });

    if (snapshot.listening) {
      const target = snapshot;
      // 已监听但缺心跳可能正在启动，给它一个完整的就绪窗口。
      snapshot = await waitWhile(snapshot, (s) => s.state === "unhealthy" && sameInstance(s, target), startTimeout);
      if (snapshot.state === "unhealthy" && sameInstance(snapshot, target)) {
        killConfirmed(target, true);
        snapshot = await waitWhile(inspect(), (s) => s.listening && !s.running && sameInstance(s, target), stopTimeout);
      }
      // magpie 可能已拉起替代进程，让它自行就绪。
      if (snapshot.state === "unhealthy" && !sameInstance(snapshot, target)) {
        snapshot = await waitWhile(snapshot, (s) => s.state === "unhealthy", startTimeout);
      }
      if (snapshot.running) return finish(snapshot, null, { reused: true });
      if (snapshot.state !== "idle") {
        return finish(snapshot, unavailable(snapshot) || "compat daemon heartbeat timeout", { reused: false });
      }
    }

    // 不删除旧心跳：它无法让空端口变健康，也可能正在被 magpie 更新。
    snapshot = inspect();
    if (snapshot.state !== "idle") {
      snapshot = await waitWhile(snapshot, (s) => s.state === "unhealthy", startTimeout);
      return finish(snapshot, snapshot.running ? null : unavailable(snapshot) || "compat daemon heartbeat timeout", { reused: snapshot.running });
    }
    const task = ops.taskOwnership();
    if (task !== "missing" && task !== "ours") {
      return finish(inspect(), "cannot confirm compat daemon scheduled task ownership", { reused: false });
    }
    snapshot = inspect();
    let taskFailed = false;
    if (snapshot.state === "idle") {
      // 已有自家任务可以直接运行；新建不使用 /F，避免覆盖并发注册的同名任务。
      if (task === "missing") {
        taskFailed = !ops.runTask(["/Create", "/TN", TASK_NAME, "/TR", ops.command(), "/SC", "ONLOGON"]).ok;
      }
      snapshot = inspect();
      if (!taskFailed && snapshot.state === "idle") {
        taskFailed = ops.taskOwnership() !== "ours" || !ops.runTask(["/Run", "/TN", TASK_NAME]).ok;
      }
    }
    snapshot = await waitWhile(inspect(), (s) => s.state === "idle" || s.state === "unhealthy", startTimeout);
    const error = unavailable(snapshot) || (taskFailed ? "schtasks create/run failed" : "compat daemon heartbeat timeout");
    return finish(snapshot, snapshot.running ? null : error, { reused: false });
  }

  async function stop() {
    const initial = inspect();
    if (initial.state === "unknown" || initial.state === "conflict") {
      return finish(initial, initial.state === "unknown" ? unavailable(initial) : null, { respawned: false });
    }
    const target = initial.listening ? { ...initial } : null;
    if (target && !target.createdAt) {
      const owner = ops.processOwner(target.pid);
      if (isCurrentDaemonOwner(owner, target.pid)) target.createdAt = owner.createdAt;
    }
    let task = ops.taskOwnership();
    if (task === "ours") {
      ops.runTask(["/End", "/TN", TASK_NAME]);
      task = ops.taskOwnership();
      if (task === "ours") {
        ops.runTask(["/Delete", "/TN", TASK_NAME, "/F"]);
        task = ops.taskOwnership();
      }
    }
    let snapshot = inspect();
    if (target && sameInstance(snapshot, target) && snapshot.listening) {
      killConfirmed(target);
      snapshot = await waitWhile(inspect(), (s) => s.listening && sameInstance(s, target), stopTimeout);
    }
    // 保留新进程的心跳，返回实际运行状态。旧 PID 已退出即完成本次停止。
    const error = snapshot.state === "unknown" ? unavailable(snapshot) :
      target && sameInstance(snapshot, target) ? "compat daemon still holds port " + DAEMON_PORT :
        task === "unknown" || task === "ours" ? "compat daemon scheduled task cleanup could not be confirmed" : null;
    return finish(snapshot, error, { respawned: Boolean(target && snapshot.listening && !sameInstance(snapshot, target)) });
  }

  // 串行化启动、停止，避免两个调用同时修改计划任务。
  function enqueue(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  return {
    ensureDaemon: () => enqueue(ensure),
    stopDaemon: () => enqueue(stop),
    daemonListening: (port) => inspect(port).listening,
    daemonStatus: () => ({ ...inspect(), lastError })
  };
}

export const { ensureDaemon, stopDaemon, daemonListening, daemonStatus } = createDaemonLifecycle();
