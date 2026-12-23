import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function readUnlockSource() {
  return fs.readFileSync(path.join(HERE, "unlock.js"), "utf8");
}

const DIAGNOSE_EXPRESSION = "(()=>{try{return JSON.stringify({u:window.__codexToolboxUnlock&&window.__codexToolboxUnlock.status(),d:document.querySelectorAll('[disabled]').length,b:Array.from(document.querySelectorAll('button')).slice(0,8).map(b=>b.textContent.trim().slice(0,16)+'|'+b.disabled+'|'+getComputedStyle(b).pointerEvents+'|'+getComputedStyle(b).opacity)})}catch(e){return JSON.stringify({error:String(e&&e.message||e)})}})()";

export function selectPageTarget(targets) {
  const list = Array.isArray(targets) ? targets : [];
  const pages = list.filter((target) => target && target.type === "page" && String(target.url || "").startsWith("app://"));
  return pages[0] || null;
}

// Each transport owns its pending requests. A late close/reply cannot touch a new socket.
function errorReply(message) {
  return { error: { message } };
}

function checked(answer, method) {
  if (answer.error) throw new Error(method + ": " + (answer.error.message || JSON.stringify(answer.error)));
  return answer.result;
}

function createConnection(ws, timeoutMs, disconnected) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const connection = {
    session: null,
    get open() { return !closed && ws.readyState === 1; },
    call(method, params = {}, sessionId, timeout = timeoutMs) {
      if (!connection.open) return Promise.resolve(errorReply("socket-closed"));
      const id = ++nextId;
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      return new Promise((resolve) => {
        const finish = (answer) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(answer);
        };
        const timer = setTimeout(() => finish(errorReply("timeout")), timeout);
        pending.set(id, { finish, sessionId });
        try { ws.send(JSON.stringify(payload)); }
        catch (error) { finish(errorReply(String(error.message || error))); }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of pending.values()) entry.finish(errorReply("socket-closed"));
      disconnected(connection);
      try { ws.close(); } catch {}
    }
  };
  ws.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    const entry = pending.get(message?.id);
    if (!entry || closed) return;
    if (message.sessionId != null && message.sessionId !== entry.sessionId) return;
    if (!message.error && (!message.result || typeof message.result !== "object" || Array.isArray(message.result))) {
      message.error = { message: "invalid-cdp-response" };
    }
    if (!message.error && message.result.exceptionDetails) {
      const details = message.result.exceptionDetails;
      message.error = { message: details.exception?.description || details.text || "evaluation-exception" };
    }
    entry.finish(message);
  });
  ws.addEventListener("close", connection.close);
  ws.addEventListener("error", connection.close);
  return connection;
}

export function createTakeover(options = {}) {
  const port = Number(options.port) || 9229;
  const intervalMs = Number(options.intervalMs) || 2000;
  const callTimeoutMs = Number(options.callTimeoutMs) || 3500;
  const fetchVersion = options.fetch || globalThis.fetch;
  const Socket = options.WebSocket || globalThis.WebSocket;
  const state = {
    running: false, connected: false, targetId: null, targetUrl: null,
    injectedAt: null, lastError: null, diagnostics: null, port,
    attachCount: 0, reloadCount: 0, lastReloadAt: null, sessionGeneration: null
  };
  let run = null;
  let stopping = null;

  function clearSession() {
    state.targetId = null;
    state.targetUrl = null;
    state.injectedAt = null;
    state.sessionGeneration = null;
    state.diagnostics = null;
  }

  function current(owner, connection = owner.connection) {
    return run === owner && !owner.stopped && owner.connection === connection;
  }

  function ready(owner) {
    const connection = owner?.connection;
    return owner && current(owner) && connection?.open && connection.session?.ready
      ? connection.session : null;
  }

  async function openSocket(owner, cleanup = false) {
    const ownsConnection = () => cleanup || current(owner);
    const response = await fetchVersion("http://127.0.0.1:" + port + "/json/version", {
      signal: AbortSignal.any([owner.abort.signal, AbortSignal.timeout(2000)])
    });
    if (response.ok === false) throw new Error("browser-version-http-" + response.status);
    const version = await response.json();
    if (!ownsConnection()) return;
    if (!version.webSocketDebuggerUrl) throw new Error("no-browser-websocket");
    const ws = new Socket(version.webSocketDebuggerUrl);
    const connection = createConnection(ws, callTimeoutMs, (closed) => {
      if (owner.connection !== closed) return;
      owner.connection = null;
      if (run === owner) {
        state.connected = false;
        clearSession();
      }
    });
    owner.connection = connection;
    try {
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          clearTimeout(timer);
          owner.abort.signal.removeEventListener("abort", aborted);
          if (error) reject(error); else resolve();
        };
        const aborted = () => finish(new Error("stopped"));
        const timer = setTimeout(() => finish(new Error("websocket-open-timeout")), callTimeoutMs);
        owner.abort.signal.addEventListener("abort", aborted, { once: true });
        ws.addEventListener("open", () => finish(), { once: true });
        ws.addEventListener("error", () => finish(new Error("websocket-open-failed")), { once: true });
        ws.addEventListener("close", () => finish(new Error("socket-closed")), { once: true });
      });
      if (!ownsConnection() || owner.connection !== connection || !connection.open) throw new Error("socket-closed");
      if (run === owner) state.connected = true;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async function releaseSession(connection, reload = false) {
    const session = connection?.session;
    if (!session) return [];
    session.ready = false;
    const errors = [];
    const step = async (method, params, sessionId = session.id) => {
      try { return checked(await connection.call(method, params, sessionId), method); }
      catch (error) { errors.push(error.message); return null; }
    };
    if (session.registration) {
      await step("Page.removeScriptToEvaluateOnNewDocument", { identifier: session.registration });
    } else if (session.registrationAttempted && reload) {
      errors.push("Page.removeScriptToEvaluateOnNewDocument: missing identifier");
    }
    await step("Runtime.evaluate", {
      expression: "window.__codexToolboxUnlock && window.__codexToolboxUnlock.stop()",
      returnByValue: false
    });
    // Refresh only once the new-document hook is removed, otherwise it would inject again.
    if (reload && !errors.length) {
      if (await step("Page.reload", { ignoreCache: false })) {
        state.reloadCount += 1;
        state.lastReloadAt = new Date().toISOString();
      }
    }
    await step("Target.detachFromTarget", { sessionId: session.id }, null);
    connection.session = null;
    return errors;
  }

  async function attach(owner, connection, target) {
    const attached = checked(await connection.call("Target.attachToTarget", { targetId: target.targetId, flatten: true }), "Target.attachToTarget");
    if (!attached.sessionId) throw new Error("attach-failed: missing sessionId");
    const session = { id: attached.sessionId, targetId: target.targetId, ready: false, registration: null, registrationAttempted: false };
    connection.session = session;
    if (!current(owner, connection)) return;
    checked(await connection.call("Page.enable", {}, session.id), "Page.enable");
    if (!current(owner, connection)) return;
    const source = readUnlockSource();
    session.registrationAttempted = true;
    owner.cleanupNeeded = true;
    const registered = checked(await connection.call("Page.addScriptToEvaluateOnNewDocument", { source }, session.id), "Page.addScriptToEvaluateOnNewDocument");
    session.registration = registered.identifier || null;
    if (!current(owner, connection)) return;
    checked(await connection.call("Runtime.evaluate", { expression: source, returnByValue: false }, session.id), "Runtime.evaluate");
    if (!current(owner, connection)) return;
    session.ready = true;
    state.targetId = target.targetId;
    state.targetUrl = target.url || null;
    state.injectedAt = new Date().toISOString();
    state.sessionGeneration = ++state.attachCount;
  }

  async function tick(owner) {
    try {
      if (!owner.connection?.open) await openSocket(owner);
      const connection = owner.connection;
      if (!current(owner, connection) || !connection?.open) return;
      const targets = checked(await connection.call("Target.getTargets"), "Target.getTargets");
      if (!current(owner, connection)) return;
      const target = selectPageTarget(targets.targetInfos);
      if (!target) throw new Error("no-app-page-target");
      if (connection.session?.targetId !== target.targetId || !connection.session.ready) {
        clearSession();
        if (connection.session) {
          // A destroyed target may reject cleanup; detach/close still releases its CDP session.
          const errors = await releaseSession(connection);
          if (errors.length) {
            if (current(owner, connection)) state.lastError = errors.join("; ");
            connection.close();
            return;
          }
        }
        if (!current(owner, connection)) return;
        await attach(owner, connection, target);
      }
      const session = ready(owner);
      if (!session) return;
      if (++owner.ticks % 3 === 0) {
        const diagnosis = checked(await connection.call("Runtime.evaluate", { expression: DIAGNOSE_EXPRESSION, returnByValue: true }, session.id), "Runtime.evaluate");
        if (ready(owner) !== session) return;
        const value = diagnosis.result?.value;
        if (typeof value === "string") {
          try { state.diagnostics = JSON.parse(value); } catch { state.diagnostics = value; }
        }
      }
      state.lastError = null;
    } catch (error) {
      if (!current(owner)) return;
      state.lastError = String(error.message || error);
      const connection = owner.connection;
      if (connection) {
        await releaseSession(connection);
        connection.close();
      }
    }
  }

  function schedule(owner) {
    if (!current(owner) || owner.tick) return;
    owner.tick = tick(owner).finally(() => { owner.tick = null; });
  }

  function createOwner(stopped = false) {
    return { connection: null, stopped, abort: new AbortController(), timer: null, tick: null,
      ticks: 0, reloading: false, reloadTask: null, cleanupNeeded: false, cleanupComplete: false };
  }

  // Recover a disabled journal after a panel restart, without registering or injecting anything.
  async function recoverCleanup(owner, reload) {
    owner.abort = new AbortController();
    let connection;
    try {
      await openSocket(owner, true);
      connection = owner.connection;
    } catch (error) {
      // No live renderer to clean in the normal never-injected startup case.
      return owner.cleanupNeeded ? ["cleanup reconnect: " + error.message] : [];
    }
    if (!connection?.open) return owner.cleanupNeeded ? ["cleanup reconnect: socket-closed"] : [];
    try {
      const targets = checked(await connection.call("Target.getTargets"), "Target.getTargets");
      const target = selectPageTarget(targets.targetInfos);
      if (!target) return [];
      const attached = checked(await connection.call("Target.attachToTarget", { targetId: target.targetId, flatten: true }), "Target.attachToTarget");
      if (!attached.sessionId) throw new Error("cleanup attach: missing sessionId");
      const session = { id: attached.sessionId, targetId: target.targetId, ready: false };
      connection.session = session;
      const probe = checked(await connection.call("Runtime.evaluate", {
        expression: owner.cleanupNeeded
          ? "Boolean(window.__codexToolboxUnlock)"
          : "Boolean(window.__codexToolboxUnlock?.status?.().active)",
        returnByValue: true
      }, session.id), "Runtime.evaluate cleanup probe");
      if (probe.result?.value === true) {
        owner.cleanupNeeded = true;
        return await releaseSession(connection, reload);
      }
      if (probe.result?.value !== false) throw new Error("cleanup probe: missing boolean result");
      checked(await connection.call("Target.detachFromTarget", { sessionId: session.id }), "Target.detachFromTarget");
      return [];
    } catch (error) {
      return [error.message];
    } finally {
      connection.close();
    }
  }

  return {
    start() {
      if (state.running) return state;
      const owner = createOwner();
      run = owner;
      state.running = true;
      state.lastError = null;
      const begin = () => {
        if (!current(owner)) return;
        schedule(owner);
        owner.timer = setInterval(() => schedule(owner), intervalMs);
        owner.timer.unref?.();
      };
      if (stopping) stopping.then(begin); else begin();
      return state;
    },
    async stop({ reload = false } = {}) {
      if (stopping && run?.stopped) {
        return await stopping;
      }
      const owner = run || (run = createOwner(true));
      if (owner.cleanupComplete) return { ...state, lastError: null };
      owner.stopped = true;
      state.running = false;
      clearInterval(owner.timer);
      owner.abort.abort();
      const previousStop = stopping;
      const task = (async () => {
        if (previousStop) await previousStop;
        await owner.tick;
        await owner.reloadTask;
        const connection = owner.connection;
        let errors;
        if (connection?.session?.registrationAttempted) {
          errors = await releaseSession(connection, reload);
          connection.close();
        } else {
          connection?.close();
          // A previous cleanup failure may have left an inactive payload whose DOM still needs refreshing.
          errors = reload || owner.cleanupNeeded ? await recoverCleanup(owner, reload) : [];
        }
        owner.cleanupComplete = !errors.length;
        if (owner.cleanupComplete) owner.cleanupNeeded = false;
        if (run === owner) {
          state.connected = false;
          clearSession();
          state.lastError = errors.length ? errors.join("; ") : null;
        }
        return { ...state, lastError: errors.length ? errors.join("; ") : null };
      })();
      stopping = task;
      try { return await task; } finally { if (stopping === task) stopping = null; }
    },
    async pushExpression(expression, extra = {}) {
      const owner = run;
      const session = ready(owner);
      if (!session) return errorReply("not-connected");
      const answer = await owner.connection.call("Runtime.evaluate", { expression, returnByValue: false, ...extra }, session.id);
      if (ready(owner) !== session) return errorReply("stale-session");
      return answer;
    },
    async reload() {
      const owner = run;
      if (!owner || !current(owner) || owner.reloading) return false;
      if (state.lastReloadAt && Date.now() - Date.parse(state.lastReloadAt) < 1200) return false;
      owner.reloading = true;
      const task = (async () => {
        const deadline = Date.now() + 4000;
        while (current(owner) && !ready(owner) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const session = ready(owner);
        if (!session) {
          if (current(owner)) state.lastError = "Page.reload: not-connected";
          return false;
        }
        try {
          checked(await owner.connection.call("Page.reload", { ignoreCache: false }, session.id, 5000), "Page.reload");
          if (owner.connection?.session !== session) return false;
          state.reloadCount += 1;
          state.lastReloadAt = new Date().toISOString();
          return true;
        } catch (error) {
          if (current(owner)) state.lastError = error.message;
          return false;
        }
      })();
      owner.reloadTask = task;
      try { return await task; }
      finally { owner.reloading = false; owner.reloadTask = null; }
    },
    status() { return { ...state }; }
  };
}
