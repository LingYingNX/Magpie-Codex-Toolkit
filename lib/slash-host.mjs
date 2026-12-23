import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createProcessSupervisor, POWERSHELL } from "./host-supervisor.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, "..", "hosts", "slash", "slash-host.ps1");
const PAYLOAD = path.join(HERE, "slash-skills.js");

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
    status: path.join(dir, "status.json")
  };
}

function readStatusFile(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function removeFlag(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function readDisableRequest(file, host, expected) {
  let token;
  try { token = fs.readFileSync(file, "utf8").trim(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const matchingPid = Number.isInteger(host?.pid) && host.pid > 0 &&
    (!expected || expected.token !== token || host.pid === expected.pid);
  const confirmed = !!token && matchingPid && host?.disableToken === token && host.state === "disabled";
  return { token, pending: !!token && !confirmed };
}

// PowerShell's round-trip date format includes seven fractional digits.
export function statusTime(value) {
  const at = Date.parse(String(value || "").replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(at) ? at : 0;
}

export function slashStatus(env = process.env) {
  const f = flags(env);
  const host = readStatusFile(f.status);
  return {
    enabled: fs.existsSync(f.enabled) && !fs.existsSync(f.disabled),
    pendingDisable: readDisableRequest(f.disabled, host).pending,
    dir: f.dir, script: SCRIPT, payload: PAYLOAD,
    host: host && typeof host === "object" ? host : null
  };
}

// The disabled marker also carries the unique request identifier. Its existence
// keeps the marker protocol compatible with previous hosts.
export function setSlashEnabled(enabled, env = process.env) {
  const f = flags(env);
  fs.mkdirSync(f.dir, { recursive: true });
  if (enabled) {
    fs.writeFileSync(f.enabled, "", "utf8");
    fs.writeFileSync(f.refresh, "", "utf8");
    removeFlag(f.disabled);
  } else {
    fs.writeFileSync(f.disabled, randomUUID(), "utf8");
    removeFlag(f.enabled);
    removeFlag(f.refresh);
  }
  return slashStatus(env);
}

export function createSlashHost(options = {}) {
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const f = flags(env);
  const delay = options.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const uninstallTimeoutMs = Number(options.uninstallTimeoutMs) || 6000;
  const supervisor = createProcessSupervisor({
    label: "斜杠技能", script: SCRIPT, cwd: path.dirname(SCRIPT), exe: env.SLASH_POWERSHELL || POWERSHELL,
    args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", SCRIPT],
    expectedExit: () => fs.existsSync(f.disabled)
  }, options);
  let closing = false;
  let closePromise = null;
  let expectedDisable = null;

  function disableRequest(host = readStatusFile(f.status)) {
    return readDisableRequest(f.disabled, host, expectedDisable);
  }

  function statusNow() {
    const stored = slashStatus(env);
    const actual = supervisor.status();
    const host = stored.host;
    const request = disableRequest(host);
    const at = statusTime(host?.at);
    const current = actual.running && host?.pid === actual.pid && at >= actual.startedAt && Date.now() - at < 15000;
    return {
      ...stored, ...actual, phase: closing ? "stopping" : actual.phase,
      pendingDisable: request.pending,
      ready: !!(stored.enabled && current && host.state === "running"),
      lastError: actual.lastError || (host?.state === "error" &&
        (current || (request.pending && host.disableToken === request.token))
        ? host.error || "斜杠技能宿主错误" : null)
    };
  }

  function ensure() {
    if (!closing) {
      if (slashStatus(env).enabled) {
        try { supervisor.ensure(true); } catch { /* retained in supervisor.status */ }
      } else if (disableRequest().pending) {
        if (now() >= (supervisor.status().retryAt || 0)) {
          beginClose(false).catch((error) => supervisor.fail(error));
        }
      } else {
        try { supervisor.ensure(false); } catch { /* retained in supervisor.status */ }
      }
    }
    return statusNow();
  }

  function kill() {
    if (!closing) supervisor.stop({ orphans: true });
  }

  function reconcile() {
    if (closing) return statusNow();
    if (!slashStatus(env).enabled && !fs.existsSync(f.disabled)) {
      try { supervisor.stop({ orphans: true }); } catch { return statusNow(); }
    }
    return ensure();
  }

  function startWatchdog(intervalMs = 20000) {
    supervisor.startWatchdog(ensure, intervalMs);
  }

  function stopWatchdog() {
    supervisor.stopWatchdog();
  }

  async function closeAttempt(force) {
    closing = true;
    let failure = null;
    try {
      const { token } = disableRequest();
      // A crashed host can leave the renderer wrapping Array.prototype.filter.
      // Launch one cleanup worker, even with the desired switch turned off.
      const child = supervisor.start({ force });
      expectedDisable = child?.pid ? { token, pid: child.pid } : null;
      const deadline = Date.now() + uninstallTimeoutMs;
      let acknowledged = false;
      while (true) {
        const host = readStatusFile(f.status);
        if (child?.pid) expectedDisable = { token, pid: child.pid };
        if (child?.pid && host?.pid === child.pid && host.disableToken === token) {
          if (host.state === "disabled") {
            acknowledged = true;
            break;
          }
          if (host.state === "error") failure = host.error || "斜杠技能卸载失败";
        }
        const actual = supervisor.status();
        if (!actual.running && actual.phase !== "starting") break;
        if (Date.now() >= deadline) break;
        await delay(250);
      }
      if (!acknowledged) throw new Error(failure || supervisor.status().lastError || "斜杠技能卸载确认超时");
      failure = null;
    } catch (error) {
      failure = String(error?.message || error);
    } finally {
      try { supervisor.stop({ orphans: true, resetFailures: !failure }); }
      catch (error) { failure = [failure, String(error?.message || error)].filter(Boolean).join("；"); }
      if (failure) supervisor.fail(failure);
      closing = false;
    }
    return statusNow();
  }

  function beginClose(force) {
    if (!closePromise) {
      closePromise = closeAttempt(force).finally(() => { closePromise = null; });
    }
    return closePromise;
  }

  async function set(enabled) {
    if (closing) {
      if (!enabled) return closePromise;
      throw new Error("斜杠技能正在卸载");
    }
    if (enabled) {
      setSlashEnabled(true, env);
      expectedDisable = null;
      try { supervisor.start({ force: true }); }
      catch { setSlashEnabled(false, env); }
      return statusNow();
    }
    const request = disableRequest();
    if (request.pending) return beginClose(true);
    if (request.token) {
      supervisor.stop({ orphans: true });
      return statusNow();
    }
    setSlashEnabled(false, env);
    return beginClose(true);
  }

  return { set, ensure, reconcile, kill, status: statusNow, startWatchdog, stopWatchdog };
}

const defaultHost = createSlashHost();
export const slashHostStatus = () => defaultHost.status();
export const setSlashHost = (enabled) => defaultHost.set(enabled);
export const reconcileSlashHost = () => defaultHost.reconcile();
export const startSlashWatchdog = (intervalMs) => defaultHost.startWatchdog(intervalMs);
