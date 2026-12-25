import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { writeJson } from "./atomic.mjs";
import { createProcessSupervisor, POWERSHELL, unregisterOwnedTask } from "./host-supervisor.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The resident scripts own their CDP lifecycle. This service owns only the
// processes it starts and the persisted switch intent.
const HOSTS = {
  skin: {
    label: "皮肤",
    dir: (env) => path.resolve(env.SKIN_DIR || path.join(PLUGIN_ROOT, "hosts", "skin")),
    script: (dir) => path.join(dir, "skin-host.ps1"),
    args: (script) => ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Watch"],
    exe: (env) => env.SKIN_POWERSHELL || POWERSHELL
  },
  dashboard: {
    label: "任务仪表盘",
    dir: (env) => path.resolve(env.TOKENLENS_DIR || path.join(PLUGIN_ROOT, "hosts", "tokenlens")),
    script: (dir) => path.join(dir, "standalone", "tokenlens-host.mjs"),
    args: (script) => [script],
    exe: (env) => env.NODE_EXE || process.execPath
  },
  dynamicWallpaper: {
    label: "动态壁纸",
    dir: (env) => path.resolve(env.DYNAMIC_WALLPAPER_DIR || path.join(PLUGIN_ROOT, "hosts", "dynamic-wallpaper")),
    script: (dir) => path.join(dir, "dynamic-wallpaper-host.mjs"),
    args: (script) => [script],
    exe: (env) => env.NODE_EXE || process.execPath
  }
};

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      skin: parsed.skin === true,
      dashboard: parsed.dashboard === true,
      dynamicWallpaper: parsed.dynamicWallpaper === true
    };
  } catch {
    return { skin: false, dashboard: false, dynamicWallpaper: false };
  }
}

export function createHosts(options = {}) {
  const env = options.env || process.env;
  const stateFile = path.join(env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), ".config", "magpie"), "codex-toolbox-hosts.json");
  const entries = Object.fromEntries(Object.entries(HOSTS).map(([name, def]) => {
    const dir = def.dir(env);
    const script = def.script(dir);
    const statusFile = path.join(path.dirname(stateFile), "codex-toolbox-" + name + "-status.json");
    let instance = null;
    const supervisor = createProcessSupervisor({
      label: def.label, script, cwd: dir, exe: def.exe(env), args: def.args(script),
      spawnEnv() {
        instance = randomUUID();
        return { CODEX_TOOLBOX_HOST_STATUS_FILE: statusFile, CODEX_TOOLBOX_HOST_INSTANCE: instance };
      }
    }, options);
    function readAck(pid) {
      try {
        const value = JSON.parse(fs.readFileSync(statusFile, "utf8"));
        if (instance && value.instance === instance && value.pid === pid &&
            ["ready", "waiting", "error"].includes(value.phase)) return value;
      } catch { /* no current acknowledgement yet */ }
      return null;
    }
    return [name, { label: def.label, dir, script, supervisor, readAck }];
  }));
  const legacyTasks = options.legacyTaskNames || ["TokenLens Host", "Codex Skin Host"];
  const unregisterTask = options.unregisterTaskImpl || unregisterOwnedTask;
  let checkedTasks = false;

  function entryOf(name) {
    if (!Object.hasOwn(entries, name)) throw new Error("unknown host: " + name);
    return entries[name];
  }

  function ensureHost(name) {
    return entryOf(name).supervisor.ensure(readState(stateFile)[name]);
  }

  function killHost(name) {
    entryOf(name).supervisor.stop({ orphans: true });
  }

  function status() {
    const stored = readState(stateFile);
    return Object.fromEntries(Object.entries(entries).map(([name, { label, dir, script, supervisor, readAck }]) => {
      const actual = supervisor.status();
      const ack = actual.running ? readAck(actual.pid) : null;
      return [name, {
        label, enabled: stored[name], ...actual, dir, script, exists: fs.existsSync(script),
        pendingDisable: !stored[name] && (actual.running || actual.pendingStop),
        phase: stored[name] && actual.phase === "running" && ack ? ack.phase : actual.phase,
        ready: !!(stored[name] && actual.running && ack?.phase === "ready"),
        lastError: actual.lastError || (ack?.phase === "error" ? ack.error || "宿主注入失败" : null)
      }];
    }));
  }

  function set(name, on) {
    const { supervisor } = entryOf(name);
    const stored = readState(stateFile);
    writeJson(stateFile, { ...stored, [name]: !!on });
    if (on) {
      try {
        supervisor.start({ force: true });
      } catch (error) {
        writeJson(stateFile, { ...readState(stateFile), [name]: false });
        throw error;
      }
    } else {
      killHost(name);
    }
    return status();
  }

  // 面板「皮肤」开关联动动态壁纸宿主：底层 set 保持单一职责，联动只放在这一层。
  // 若用户在工具箱关闭「皮肤」，同时记录偏好，后续插件重启不会自动把动态壁纸重新拉起。
  function setSkinWithDynamic(on, options = {}) {
    const persistFile = path.join(path.dirname(stateFile), "codex-toolbox-skin-dynamic-pref.json");
    if (!options.recover) {
      writeJson(persistFile, { disabledWithSkin: !on });
    }
    const skinStatus = set("skin", on);
    let preference = { disabledWithSkin: false };
    try { preference = JSON.parse(fs.readFileSync(persistFile, "utf8")); } catch { }
    const shouldEnableDynamic = !!on && !(options.recover && preference.disabledWithSkin === true);
    try {
      set("dynamicWallpaper", shouldEnableDynamic);
    } catch { /* 动态壁纸单独失败不阻断静态皮肤 */ }
    return { ...status(), skin: status().skin || skinStatus.skin };
  }

  function reconcile() {
    const supervisors = Object.values(entries).map(({ supervisor }) => supervisor);
    if (!checkedTasks) {
      checkedTasks = true;
      for (const task of legacyTasks) {
        try { unregisterTask(task, supervisors.map(({ pattern }) => pattern)); } catch { /* best effort */ }
      }
    }
    for (const name of Object.keys(entries)) {
      const { supervisor } = entries[name];
      try {
        if (readState(stateFile)[name]) ensureHost(name);
        else supervisor.stop({ orphans: true });
      } catch { /* supervisor records the error for status and retries */ }
    }
    return status();
  }

  function startWatchdog(intervalMs = 20000) {
    for (const [name, { supervisor }] of Object.entries(entries)) {
      supervisor.startWatchdog(() => {
        try { ensureHost(name); } catch { /* reported by supervisor */ }
      }, intervalMs);
    }
  }

  function stopWatchdog() {
    for (const { supervisor } of Object.values(entries)) supervisor.stopWatchdog();
  }

  return { stateFile, set, setSkinWithDynamic, status, reconcile, ensureHost, killHost, startWatchdog, stopWatchdog };
}

export const hosts = createHosts();
export const hostStatus = () => hosts.status();
export const setHost = (name, on) => hosts.set(name, on);
export const setSkinWithDynamic = (on, options) => hosts.setSkinWithDynamic(on, options);
export const reconcileHosts = () => hosts.reconcile();
export const startHostWatchdog = (intervalMs) => hosts.startWatchdog(intervalMs);
