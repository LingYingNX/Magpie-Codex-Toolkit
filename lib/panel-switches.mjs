const SWITCH_NAMES = ["inject", "skin", "dashboard", "slash"];
export const SWITCH_ROUTES = new Map([
  ["/api/inject", "inject"],
  ["/api/host/skin", "skin"],
  ["/api/host/dashboard", "dashboard"],
  ["/api/host/slash", "slash"]
]);

// 用户期望状态决定切换方向。状态、错误、互斥和恢复都由此模块统一管理。
export function createPanelSwitches({ adapters, recover }) {
  const errors = Object.fromEntries(SWITCH_NAMES.map((name) => [name, null]));
  let busy = null;
  let busyError = null;

  function status() {
    const switches = Object.fromEntries(SWITCH_NAMES.map((name) => {
      const value = adapters[name].status();
      if (value.ready === true && !value.lastError && !value.pendingDisable) errors[name] = null;
      return [name, { ...value, lastError: errors[name] || value.lastError || null }];
    }));
    return { switches, busy, busyError };
  }

  function flags() {
    const { switches } = status();
    return { ...Object.fromEntries(SWITCH_NAMES.map((name) => [name, Boolean(switches[name].enabled)])), details: switches };
  }

  async function toggle(name) {
    if (!SWITCH_NAMES.includes(name)) return { status: 404, error: "unknown switch" };
    if (busy) return { status: 409, error: "busy", busy, busyError };
    const adapter = adapters[name];
    const current = adapter.status();
    const enable = !current.enabled && !current.pendingDisable && !["disabling", "rollback"].includes(current.phase);
    busy = name === "inject" ? (enable ? "enabling" : "disabling") : "host:" + name;
    errors[name] = null;
    busyError = null;
    try {
      const result = await adapter.set(enable);
      if (result?.lastError) errors[name] = result.lastError;
    } catch (error) {
      errors[name] = String(error?.message || error);
    } finally {
      busyError = errors[name];
      busy = null;
    }
    const response = status();
    return { status: errors[name] ? 500 : 200, error: errors[name], name, ...response };
  }

  async function startup() {
    if (busy) return;
    busy = "recovering";
    try {
      for (const name of SWITCH_NAMES) {
        try {
          const result = await recover[name]?.();
          if (result?.lastError) errors[name] = result.lastError;
        } catch (error) {
          errors[name] = String(error?.message || error);
        }
      }
    } finally {
      busyError = Object.values(errors).filter(Boolean).join("; ") || null;
      busy = null;
    }
  }

  return { flags, status, toggle, startup };
}
