// 动态壁纸宿主：独立 Node 进程，与静态皮肤 skin-host.ps1 完全解耦。
// 单条 browser 级 CDP 连接统一管理主页面与网页壁纸 iframe 子 target 的 Fetch 拦截和脚本执行。
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createWallpaperCatalog, resolveWallpaperFilePath } from "./catalog.mjs";
import {
  buildInlineFulfillParams,
  createFileFulfillParams,
  headerValue,
  resolveVirtualRequest
} from "./media-range.mjs";
import { buildWallpaperWebBundle } from "./web-bundle.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKIN_PAYLOAD_PATH = path.resolve(HERE, "..", "skin", "skin.js");
const PAYLOAD_PATH = path.resolve(HERE, "..", "skin", "dynamic-wallpaper.js");
const GLOBAL_KEY = "__codexDynWallpaperRuntime";
const VIRTUAL_FETCH_PATTERN = "https://we-wallpaper.local/*";

export class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    socket.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8")); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "CDP error"));
        else resolve(msg.result || {});
        return;
      }
      for (const listener of [...this.listeners]) {
        try { listener(msg); } catch { }
      }
    });
    socket.addEventListener("close", () => this.markClosed());
    socket.addEventListener("error", () => { });
  }

  static connect(url, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let socket;
      try { socket = new WebSocket(url); } catch (error) { reject(error); return; }
      const timer = setTimeout(() => {
        try { socket.close(); } catch { }
        reject(new Error("连接 Codex CDP 超时"));
      }, timeoutMs);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(new CdpClient(socket)); }, { once: true });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Codex CDP WebSocket 连接失败"));
      }, { once: true });
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error("CDP 连接已关闭"));
    const id = ++this.nextId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error("CDP 超时: " + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  markClosed() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("CDP 连接已断开"));
    }
    this.pending.clear();
  }

  close() {
    this.markClosed();
    try { this.socket.close(); } catch { }
  }
}

export async function findMainPageTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  const list = await res.json();
  return list.filter((t) => t.type === "page" && t.url.startsWith("app://") && t.webSocketDebuggerUrl);
}

export async function readLimitedTextFile(project, relativePath, maxBytes) {
  const abs = resolveWallpaperFilePath(project.directory, relativePath);
  if (!abs) throw new Error("非法相对路径: " + relativePath);
  const stat = await fsp.stat(abs);
  if (!stat.isFile()) throw new Error("不是文件: " + relativePath);
  if (stat.size > maxBytes) throw new Error("文件超过大小限制: " + relativePath);
  return fsp.readFile(abs, "utf8");
}

export function createDynamicWallpaperHost(options = {}) {
  const port = Number(options.port || process.env.DYN_WALLPAPER_CDP_PORT || 9229);
  const statusFile = options.statusFile || process.env.CODEX_TOOLBOX_HOST_STATUS_FILE || null;
  const hostInstance = options.hostInstance || process.env.CODEX_TOOLBOX_HOST_INSTANCE || null;
  const logPath = options.logPath || path.join(HERE, "dynamic-wallpaper-host.log");
  const configDir = options.configDir || process.env.MAGPIE_CONFIG_DIR || path.join(process.env.USERPROFILE || "", ".config", "magpie");
  const catalog = options.catalog || createWallpaperCatalog({ configDir });
  const readTextFile = options.readTextFile || readLimitedTextFile;
  const connectImpl = options.connectImpl || CdpClient.connect;
  const sleepImpl = options.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const bundles = new Map();
  let bundleSeq = 0;
  let shuttingDown = false;

  function log(message) {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    try { appendFileSync(logPath, line, "utf8"); } catch { }
  }

  function reportStatus(phase, error = "") {
    if (!statusFile || !hostInstance) return;
    try {
      fs.mkdirSync(path.dirname(statusFile), { recursive: true });
      fs.writeFileSync(statusFile, JSON.stringify({
        pid: process.pid, instance: hostInstance, phase, error: error || "", at: new Date().toISOString()
      }), "utf8");
    } catch { }
  }

  async function handleFetchPaused(cdp, sessionId, params) {
    const { requestId, request } = params;
    try {
      if (request.method === "OPTIONS") {
        await cdp.send("Fetch.fulfillRequest", buildInlineFulfillParams(requestId, 204, "text/plain", ""), sessionId);
        return;
      }
      const resolved = await resolveVirtualRequest(request.url, { getProject: (id) => catalog.getProject(id) });
      if (!resolved) {
        await cdp.send("Fetch.fulfillRequest", buildInlineFulfillParams(requestId, 404, "text/plain", "not found"), sessionId);
        return;
      }
      const range = headerValue(request.headers, "range");
      const extra = resolved.relativePath.endsWith(".js") || resolved.relativePath.endsWith(".mjs")
        ? { "Content-Type": "text/javascript; charset=utf-8" } : {};
      await cdp.send("Fetch.fulfillRequest",
        await createFileFulfillParams(requestId, resolved.file.path, resolved.file.size, range, extra), sessionId);
    } catch (error) {
      log(`Fetch 处理失败 ${request.url}: ${error?.message || error}`);
      try { await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }, sessionId); } catch { }
    }
  }

  async function handleRpc(cdp, rawPayload, pageSessionId = undefined) {
    let req;
    try { req = JSON.parse(String(rawPayload || "")); } catch { return; }
    if (!req || !req.id) return;
    const reply = async (ok, value) => {
      if (cdp.closed) return;
      await cdp.send("Runtime.evaluate", {
        expression: `window.${GLOBAL_KEY} && window.${GLOBAL_KEY}.onHostResult(${JSON.stringify(req.id)}, ${ok ? "true" : "false"}, ${JSON.stringify(value)})`,
        returnByValue: true
      }, pageSessionId).catch(() => { });
    };
    try {
      if (req.action === "list") {
        const list = await catalog.list({ refresh: Boolean(req.args && req.args.refresh) });
        // 启动时页面可能在首次附着后重建，返回目录前为当前文档重新启用本地媒体拦截。
        await cdp.send("Fetch.enable", { patterns: [{ urlPattern: VIRTUAL_FETCH_PATTERN, requestStage: "Request" }] }, pageSessionId);
        await reply(true, list);
        return;
      }
      if (req.action === "setDir") {
        const customDir = req.args ? req.args.customDir : null;
        if (customDir && !fs.existsSync(customDir)) {
          await reply(true, { error: "目录不存在：" + customDir });
          return;
        }
        catalog.setCustomDir(customDir);
        await reply(true, await catalog.list({ refresh: true }));
        return;
      }
      if (req.action === "prepareWeb") {
        const project = await catalog.getProject(String(req.args?.id || ""));
        if (!project || project.type !== "web") throw new Error("未找到可内嵌的网页壁纸");
        const bundle = await buildWallpaperWebBundle(project, readTextFile);
        const bundleId = `b${++bundleSeq}-${Date.now()}`;
        if (bundles.size >= 4) bundles.delete(bundles.keys().next().value);
        bundles.set(bundleId, { project, bundle, executed: new Map() });
        await reply(true, { bundleId, html: bundle.html });
        return;
      }
      if (req.action === "mountWeb") {
        const token = String(req.args?.token || "");
        const bundleId = String(req.args?.bundleId || "");
        const entry = bundles.get(bundleId);
        if (!entry || !token) { await reply(true, { done: true }); return; }
        const htmlWithBase = injectBaseTag(entry.bundle.html,
          "https://we-wallpaper.local/asset/" + encodeURIComponent(entry.project.id) + "/");
        await reply(true, await mountWebInFrame(cdp, token, bundleId, entry, htmlWithBase));
        return;
      }
      if (req.action === "teardownWeb") {
        const token = String(req.args?.token || "");
        for (const entry of bundles.values()) {
          const st = entry.executed.get(token);
          if (st) {
            try { await cdp.send("Fetch.disable", {}, st.sessionId); } catch { }
            entry.executed.delete(token);
          }
        }
        await reply(true, { ok: true });
        return;
      }
      await reply(false, "未知操作：" + String(req.action || ""));
    } catch (error) {
      await reply(false, String(error?.message || error));
    }
  }

  function injectBaseTag(html, baseUrl) {
    const tag = `<base href="${baseUrl}">`;
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + tag);
    if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => m + "<head>" + tag + "</head>");
    return tag + html;
  }

  async function findIframeSessionByToken(cdp, token) {
    const targetsResult = await cdp.send("Target.getTargets");
    const iframes = (targetsResult.targetInfos || []).filter((t) => t.type === "iframe" && (t.url === "about:srcdoc" || t.title === token));
    for (const info of iframes) {
      const att = await cdp.send("Target.attachToTarget", { targetId: info.targetId, flatten: true });
      const sessionId = att.sessionId;
      const titleRes = await cdp.send("Runtime.evaluate", { expression: "document.title", returnByValue: true }, sessionId).catch(() => null);
      if (titleRes?.result?.value === token) return { targetId: info.targetId, sessionId };
      try { await cdp.send("Target.detachFromTarget", { sessionId }); } catch { }
    }
    return null;
  }

  async function mountWebInFrame(cdp, token, bundleId, entry, html) {
    void bundleId;
    let state = entry.executed.get(token);
    if (!state) {
      const found = await findIframeSessionByToken(cdp, token);
      if (!found) return { done: false, phase: "waiting-target" };
      await cdp.send("Page.enable", {}, found.sessionId);
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: VIRTUAL_FETCH_PATTERN, requestStage: "Request" }] }, found.sessionId);
      state = { ...found, slots: new Set(), bridgeDone: false, mounted: false };
      entry.executed.set(token, state);
    }
    if (!state.mounted) {
      const tree = await cdp.send("Page.getFrameTree", {}, state.sessionId);
      const frameId = tree?.frameTree?.frame?.id || null;
      if (!frameId) return { done: false, phase: "waiting-frame" };
      await cdp.send("Page.setDocumentContent", { frameId, html }, state.sessionId);
      state.mounted = true;
      return { done: false, phase: "written" };
    }
    return runScriptsOnSession(cdp, state, entry);
  }

  async function runScriptsOnSession(cdp, state, entry) {
    try {
      await cdp.send("Runtime.evaluate", { expression: "1", returnByValue: true }, state.sessionId, 3000);
    } catch {
      return { done: false, phase: "reconnecting" };
    }
    const slotEval = await cdp.send("Runtime.evaluate", {
      expression: "JSON.stringify({ready: document.readyState, slots: Array.from(document.querySelectorAll('script[data-codex-dyn-slot]')).map(el => Number(el.getAttribute('data-codex-dyn-slot')))})",
      returnByValue: true
    }, state.sessionId);
    let parsed = { ready: "loading", slots: [] };
    try { parsed = JSON.parse(slotEval.result?.value || "{}"); } catch { }
    const slotOrder = Array.isArray(parsed.slots) ? parsed.slots : [];

    if (!state.bridgeDone) {
      await cdp.send("Runtime.evaluate", { expression: entry.bundle.bridgeScript, returnByValue: true }, state.sessionId);
      state.bridgeDone = true;
    }

    let executedThisRound = false;
    for (const slot of slotOrder) {
      if (state.slots.has(slot)) continue;
      const item = entry.bundle.scripts[slot];
      state.slots.add(slot);
      if (!item || !item.code) continue;
      const wrapped = `(function(){ try {\n${item.code}\n} catch (e) { console.error("[codex-dyn] script error", ${JSON.stringify(item.label)}, e && e.stack || e); } })()`;
      await cdp.send("Runtime.evaluate", { expression: wrapped, returnByValue: true, timeout: 15000 }, state.sessionId, 18000)
        .catch((err) => log(`脚本执行失败 ${item.label}: ${err.message}`));
      executedThisRound = true;
    }

    // 以 DOM 里实际存在的脚本槽位为准；文档 complete 后所有已解析槽位均已执行即视为完成。
    const pendingSlots = slotOrder.filter((s) => !state.slots.has(s));
    const done = pendingSlots.length === 0;
    return { done, executedThisRound, completed: state.slots.size, total: slotOrder.length };
  }

  const readyPages = new Set();
  async function runSession(pageTarget) {
    const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    const ver = await verRes.json();
    const cdp = await connectImpl(ver.webSocketDebuggerUrl);
    let pageSessionId = null;
    const skinSource = () => fs.readFileSync(SKIN_PAYLOAD_PATH, "utf8");
    const source = () => fs.readFileSync(PAYLOAD_PATH, "utf8");
    const sourceVersion = () => (source().match(/var VERSION = "([^"]+)"/) || [])[1];
    let heartbeat = null;
    let hotSwapTimer = null;

    cdp.on((msg) => {
      if (msg.method === "Fetch.requestPaused") {
        void handleFetchPaused(cdp, msg.sessionId || pageSessionId, msg.params);
        return;
      }
    });

    const activateOnPage = async () => {
      await cdp.send("Runtime.enable", {}, pageSessionId);
      await cdp.send("Page.enable", {}, pageSessionId);
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: skinSource() }, pageSessionId);
      await cdp.send("Runtime.evaluate", { expression: skinSource(), returnByValue: true, awaitPromise: true }, pageSessionId);
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: source() }, pageSessionId);
      await cdp.send("Runtime.evaluate", { expression: source(), returnByValue: true, awaitPromise: true }, pageSessionId);
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: VIRTUAL_FETCH_PATTERN, requestStage: "Request" }] }, pageSessionId);
    };

    try {
      const attached = await cdp.send("Target.attachToTarget", { targetId: pageTarget.id, flatten: true });
      pageSessionId = attached.sessionId;
      await activateOnPage();
      readyPages.add(pageTarget.id);
      reportStatus("ready");
      log(`已附着主页面 ${pageTarget.id}，动态壁纸载荷已注入`);
      // Electron 下多个 CDP 客户端同时附着同一页面时 Runtime.addBinding 的 bindingCalled 会串到别的会话，
      // 因此改用窗口队列拉取：渲染器 push 到 window.__codexDynWallpaperInbox，宿主每 250ms 原子取出并处理。
      let rpcRunning = false;
      heartbeat = setInterval(() => {
        if (cdp.closed || !pageSessionId) return;
        void cdp.send("Runtime.evaluate", {
          expression: `(function(){
            var rt = window.${GLOBAL_KEY};
            if (!rt) return null;
            rt.ping();
            var q = window.__codexDynWallpaperInbox || [];
            window.__codexDynWallpaperInbox = [];
            return q;
          })()`,
          returnByValue: true
        }, pageSessionId).then(async (res) => {
          if (res.result?.value === null || res.result?.value === undefined) {
            if (!cdp.closed) {
              await cdp.send("Runtime.evaluate", { expression: source, returnByValue: true }, pageSessionId).catch(() => { });
            }
            return;
          }
          const list = Array.isArray(res.result.value) ? res.result.value : [];
          for (const payload of list) {
            await handleRpc(cdp, payload, pageSessionId).catch((e) => log(`RPC 异常: ${e.message}`));
          }
          void rpcRunning;
        }).catch(() => {
          if (!cdp.closed && pageSessionId) {
            void cdp.send("Runtime.evaluate", { expression: source, returnByValue: true }, pageSessionId).catch(() => { });
          }
        });
      }, 250);
      // 每 5s 比对一次源码 VERSION，版本变化时在页面内热替换，避免改完文件还要重启宿主。
      hotSwapTimer = setInterval(() => {
        if (cdp.closed || !pageSessionId) return;
        const expected = sourceVersion();
        void cdp.send("Runtime.evaluate", {
          expression: `(window.${GLOBAL_KEY} && window.${GLOBAL_KEY}.version) || null`,
          returnByValue: true
        }, pageSessionId).then((res) => {
          const running = res.result?.value || null;
          if (expected && running !== expected && !cdp.closed) {
            log(`检测到载荷版本变化 ${running} -> ${expected}，热替换`);
            return cdp.send("Runtime.evaluate", { expression: source(), returnByValue: true }, pageSessionId);
          }
          return null;
        }).catch(() => { });
      }, 5000);

      await new Promise((resolve) => {
        const off = cdp.on((msg) => {
          if (msg.method === "Target.detachedFromTarget" && msg.params?.sessionId === pageSessionId) {
            off();
            resolve();
          }
        });
        const check = setInterval(() => {
          if (cdp.closed || shuttingDown) {
            clearInterval(check);
            off();
            resolve();
          }
        }, 1000);
      });
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (hotSwapTimer) clearInterval(hotSwapTimer);
      try { await cdp.send("Fetch.disable", {}, pageSessionId); } catch { }
      cdp.close();
      readyPages.delete(pageTarget.id);
      if (!readyPages.size) reportStatus("waiting");
    }
  }

  async function run() {
    log(`动态壁纸宿主启动（端口 ${port}）`);
    reportStatus("waiting");
    const sessions = new Map();
    while (!shuttingDown) {
      let pages = [];
      try { pages = await findMainPageTargets(port); } catch { pages = []; }
      for (const page of pages) {
        if (sessions.has(page.id)) continue;
        const task = runSession(page).catch((error) => {
          log(`窗口会话结束 ${page.id}：${error?.message || error}`);
          if (!readyPages.size) reportStatus("error", String(error?.message || error));
        }).finally(() => sessions.delete(page.id));
        sessions.set(page.id, task);
        log(`发现主页面 ${page.id}，已加入动态壁纸会话`);
      }
      if (!sessions.size) reportStatus("waiting");
      if (readyPages.size) reportStatus("ready");
      await sleepImpl(2000);
    }
    if (sessions.size) {
      await Promise.allSettled(sessions.values());
    }
  }

  function stop() {
    shuttingDown = true;
  }

  return { run, stop, handleFetchPaused, handleRpc };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = createDynamicWallpaperHost();
  const shutdown = () => { host.stop(); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  host.run().then(() => process.exit(0), (error) => {
    console.error(error);
    process.exit(1);
  });
}
