import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { paths, setInjection, state } from "./lib/config.mjs";
import { createTakeover } from "./lib/takeover.mjs";
import { daemonStatus, ensureDaemon, stopDaemon } from "./lib/chatgpt-compat.mjs";
import { disableVirtualAuth, enableVirtualAuth, virtualAuthStatus } from "./lib/virtual-auth.mjs";
import { clearLaunchEnv, launchEnvStatus, setLaunchEnv } from "./lib/launch-env.mjs";
import { certificateStatus, ensureCertificate, revokeCertificate } from "./lib/cert.mjs";
import { ensureUiService, removeUiServiceTask, uiServiceStatus, PANEL_PORT } from "./lib/ui-service.mjs";
import { hostStatus, setHost, reconcileHosts, startHostWatchdog } from "./lib/hosts.mjs";
import { slashHostStatus, setSlashHost, reconcileSlashHost, startSlashWatchdog } from "./lib/slash-host.mjs";
import { createGitBadgePoller } from "./lib/git-badge.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.join(HERE, "ui");
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'";
const SWITCH_SVG = {
  on: '<svg width="60" height="34" viewBox="0 0 60 34" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="1" y="1" width="58" height="32" rx="16" fill="#007bff" stroke="#007bff"/><circle cx="43" cy="17" r="12" fill="#fff"/></svg>',
  off: '<svg width="60" height="34" viewBox="0 0 60 34" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="1" y="1" width="58" height="32" rx="16" fill="#fff" stroke="#adb5bd"/><circle cx="17" cy="17" r="12" fill="#adb5bd"/></svg>'
};

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml"
};

export function isSameOrigin(origin, port) {
  if (!origin) return true;
  return origin === "http://127.0.0.1:" + port || origin === "http://localhost:" + port;
}

export function staticPath(rel) {
  const clean = decodeURIComponent(rel).replace(/^\/+/, "") || "index.html";
  const file = path.resolve(UI, clean);
  const relative = path.relative(UI, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  if (!TYPES[path.extname(file)]) return null;
  return file;
}

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

// 浏览器点 <a> 时是导航请求：优先回 HTML，别把 JSON 直接摊在页面上。
export function wantsHtml(req) {
  const accept = String(req.headers["accept"] || "").toLowerCase();
  if (accept.includes("application/json")) return false;
  return accept.includes("text/html") || accept.includes("*/*") || accept === "";
}

// 跨站闸只挡没有面板 token 的自动触发（别的网页里的 <img>/fetch）。
// 用户从面板点 <a> 开关时，magpie 转发会把导航打上 cross-site，
// 但它带着面板页面里的 token；授权交给 tokenMatches，这里放行。
export function blocksCrossSite(fetchSite, pathname, authorized) {
  return fetchSite === "cross-site" && !authorized && pathname.startsWith("/api/");
}

function numberFrom(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}

function switchRow(id, label, href, on, desc) {
  return '<a id="toggle-' + id + '" class="row" role="switch" aria-checked="' + (on ? "true" : "false") + '" aria-label="' + escapeHtml(label) + '" href="' + href + '">' +
    '<span class="label"><b>' + escapeHtml(label) + '</b>' + desc + '</span>' +
    '<span class="ctrl"><span class="switch"><input type="checkbox" hidden ' + (on ? "checked" : "") + ' tabindex="-1" aria-hidden="true"><span class="slider"></span></span>' +
    '<span class="svg-switch">' + (on ? SWITCH_SVG.on : SWITCH_SVG.off) + '</span></span>' +
    '</a>';
}

function panelRows(token, flags) {
  const q = "?token=" + encodeURIComponent(token);
  const items = [
    ["inject", "注入", "/api/inject" + q, flags.inject,
      ["codex的部分设置功能需要登录才可以进行更改，注入即可绕过", "配置改动需要重启 Codex 才会生效"]],
    ["skin", "皮肤", "/api/host/skin" + q, flags.skin,
      ["开启后给 Codex 桌面版加壁纸，并在「设置 → 外观」里出现皮肤面板"]],
    ["dashboard", "任务仪表盘", "/api/host/dashboard" + q, flags.dashboard,
      ["开启后在 Codex 输入框下方显示实时 tok/s 与用量面板"]],
    ["slash", "Codex 斜杠技能", "/api/host/slash" + q, flags.slash,
      ["开启后 Codex 的 / 命令可触发 Skills；首次开启需完全退出并重启 Codex"]]
  ];
  return items.map((item) => {
    const [id, label, href, on, notes] = item;
    const desc = notes.map((note) => '<small>' + escapeHtml(note) + "</small>").join("");
    return '<div class="item">' + switchRow(id, label, href, on, desc) + "</div>";
  }).join("\n");
}

function panelFlags() {
  const st = hostStatus();
  return {
    inject: state().enabled,
    skin: st.skin.running,
    dashboard: st.dashboard.running,
    slash: slashHostStatus().enabled
  };
}

export function panelHtml(token, flags, error) {
  return fs.readFileSync(path.join(UI, "index.html"), "utf8")
    .replace("__ROWS__", () => panelRows(token, flags))
    .replace("__ERROR__", () => (error ? escapeHtml(error) : ""));
}

function renderIndex(res, token, flags, status = 200, error = "") {
  res.writeHead(status, {
    "content-type": TYPES[".html"],
    "cache-control": "no-store",
    "content-security-policy": CSP
  });
  res.end(panelHtml(token, flags, error));
}

function serveStatic(res, rel) {
  let file;
  try { file = staticPath(rel); } catch { return json(res, 403, { error: "forbidden" }); }
  if (!file) return json(res, 403, { error: "forbidden" });
  let body;
  try {
    body = fs.readFileSync(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  res.writeHead(200, {
    "content-type": TYPES[path.extname(file)] || "application/octet-stream",
    "cache-control": "no-store",
    "content-security-policy": CSP
  });
  res.end(body);
}

let takeover = null;
let gitBadge = null;
let busy = null;
let busyError = null;
let lastTimings = null;
const TIMING_LOG = path.join(os.homedir(), ".config", "magpie", "codex-toolbox-timing.log");

function roundMs(start) {
  return Math.round((performance.now() - start) * 10) / 10;
}

// 跑一组步骤。默认「失败继续」并收集错误；collector 给了就同时记录每步耗时，
// stopOnError 给了就遇错立即抛（开启注入用这个，好让外层回滚）。
// 以前这里是三个近似实现（runSteps / runStepsTimed / recordStep），改一处漏两处。
export async function runSteps(steps, options = {}) {
  const { collector = null, stopOnError = false } = options;
  const errors = [];
  for (const [label, fn] of steps) {
    const start = performance.now();
    try {
      await fn();
      if (collector) collector.push({ label, ms: roundMs(start), error: null });
    } catch (error) {
      const message = String((error && error.message) || error);
      errors.push(label + ": " + message);
      if (collector) collector.push({ label, ms: roundMs(start), error: message });
      if (stopOnError) throw error;
    }
  }
  return errors;
}

async function cleanupEnabling() {
  const errors = await runSteps([
    ["daemon", async () => {
        const r = await stopDaemon();
        // stopDaemon 不抛异常，只把原因写进 lastError；这里显式失败，
        // 否则「关掉了」但 8000 还被 magpie 起的 bun 子进程占着也不会报错。
        if (r && r.lastError) throw new Error(r.lastError);
      }],
    ["launch env", async () => { await clearLaunchEnv(); }],
    ["certificate", async () => { await revokeCertificate(); }],
    ["virtual login", async () => { disableVirtualAuth(paths()); }],
    ["takeover", async () => { if (gitBadge) gitBadge.stop(); await takeover.stop().catch(() => {}); }]
  ]);
  if (errors.length) throw new Error(errors.join("; "));
}

async function applyInjection(enabling, options = {}) {
  const { startup = false } = options;
  busyError = null;
  const steps = [];
  const started = performance.now();
  try {
    if (enabling) {
      // 开启：任一步失败就抛，交给下面的回滚；每步耗时记进 steps 供面板展示。
      await runSteps([
        ["certificate", () => ensureCertificate()],
        ["virtual login", async () => { enableVirtualAuth(paths()); }],
        ["launch env", async () => {
          if (!(await setLaunchEnv())) throw new Error("launch env failed");
        }],
        ["daemon", async () => {
          const daemon = await ensureDaemon();
          if (!daemon.running) throw new Error("compat daemon failed: " + (daemon.lastError || ""));
        }],
        // 面板重启时配置与注入态本来就是一致的：只重新 attach，不重写配置、不刷新页面。
        ["config", async () => { if (!startup) setInjection(true); }],
        ["takeover start", async () => { takeover.start(); if (gitBadge) gitBadge.start(); }],
        ["reload", async () => { if (!startup) await takeover.reload().catch(() => {}); }]
      ], { collector: steps, stopOnError: true });
    } else {
      const errors = await runSteps([
        ["daemon", async () => {
          const r = await stopDaemon();
          // stopDaemon 不抛异常，只把原因写进 lastError；这里显式失败，
          // 否则「关掉了」但 8000 还被 magpie 起的 bun 子进程占着也不会报错。
          if (r && r.lastError) throw new Error(r.lastError);
        }],
        ["launch env", async () => { await clearLaunchEnv(); }],
        ["certificate", async () => { await revokeCertificate(); }],
        ["virtual login", async () => { disableVirtualAuth(paths()); }],
        ["config", async () => { setInjection(false); }],
        ["takeover", async () => {
          // 关闭时刷新一次，让解锁脚本对 DOM 的改动（去掉的 disabled / 内联 opacity）
          // 立刻清掉、页面回到未注入外观；随即解绑注入。reload() 自带 1.2s 去重，
          // 不会和别的刷新请求叠加成「重复刷新」。
          if (gitBadge) gitBadge.stop();
          await takeover.reload().catch(() => {});
          await takeover.stop().catch(() => {});
        }]
      ], { collector: steps });
      if (errors.length) busyError = errors.join("; ");
    }
  } catch (error) {
    busyError = String((error && error.message) || error);
    if (enabling) {
      try {
        await cleanupEnabling();
      } catch (rollbackError) {
        busyError += "; rollback failed: " + String((rollbackError && rollbackError.message) || rollbackError);
      }
      try {
        setInjection(false);
      } catch (restoreError) {
        busyError += "; config restore failed: " + String((restoreError && restoreError.message) || restoreError);
      }
    }
  } finally {
    const totalMs = roundMs(started);
    lastTimings = { at: new Date().toISOString(), enabling, totalMs, steps };
    try { fs.appendFileSync(TIMING_LOG, JSON.stringify(lastTimings) + "\n"); } catch {}
    busy = null;
  }
}

// 端口两条来源：插件选项（magpie 会通过 options 传它分配的端口）优先，缺省回落
// package.json 里的 PANEL_PORT。页面（page/boot.js）读的是同一个选项值，两边必须一致，
// 否则页面会导航到没人监听的端口（远程 / magpie web 下尤其明显）。
export function resolvePort(options) {
  const value = Number(options && options.port);
  return Number.isFinite(value) && value > 0 && value < 65536 ? value : PANEL_PORT;
}

function start(options = {}) {
  const port = resolvePort(options);
  const host = "127.0.0.1";
  const token = crypto.randomBytes(32).toString("hex");
  takeover = createTakeover({ port: numberFrom(options.cdpPort, 9229, 1, 65535) });
  gitBadge = createGitBadgePoller({ takeover });
  const tokenMatches = (given) => {
    const left = Buffer.from(String(given || ""));
    const right = Buffer.from(token);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  };

  const server = http.createServer(async (req, res) => {
    const hostHeader = String(req.headers.host || "").toLowerCase();
    if (![host + ":" + port, "localhost:" + port].includes(hostHeader)) {
      return json(res, 403, { error: "bad host" });
    }
    const origin = String(req.headers.origin || "");
    if (!isSameOrigin(origin, port)) return json(res, 403, { error: "bad origin" });
    // 开关是 GET 链接（面板没有 JS），浏览器不会给这类请求带 Origin；
    // 用 Sec-Fetch-Site 挡跨站触发：别的网页里的 <img src="…/api/inject?token=…">
    // 会带 cross-site，用户自己点面板里的链接是 same-origin / none。
    // magpie 页面每次会话的 GUI 端口随机，boot.js 跳到 4399 会被判 cross-site，
    // 所以这道闸只管有副作用的 /api/*，页面导航（GET / 与静态资源）照常渲染。
    const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (req.method === "OPTIONS") {
      res.writeHead(204, { allow: "GET, POST, OPTIONS" });
      return res.end();
    }

    const url = new URL(req.url || "/", "http://" + hostHeader);
    const suppliedToken = url.searchParams.get("token") || String(req.headers["x-service-token"] || "");
    if (blocksCrossSite(fetchSite, url.pathname, tokenMatches(suppliedToken))) return json(res, 403, { error: "cross-site" });

    if (req.method === "GET" && url.pathname === "/") {
      return renderIndex(res, token, panelFlags(), 200, busyError);
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      if (!tokenMatches(suppliedToken)) return json(res, 403, { error: "bad token" });
      return json(res, 200, {
        ok: true,
        ...state(),
        takeover: takeover ? takeover.status() : null,
        compat: daemonStatus(),
        virtualAuth: virtualAuthStatus(paths()),
        launchEnv: launchEnvStatus(),
        certificate: certificateStatus(),
        uiService: uiServiceStatus(),
        hosts: hostStatus(),
        slash: slashHostStatus(),
        busy,
        busyError,
        lastTimings
      });
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/inject") {
      // 开关是 <a> 导航：busy / 坏 token 也必须回页面，否则浏览器会把 409 的
      // JSON 当正文显示出来（用户看到 {"error":"busy",...}）。
      const html = wantsHtml(req);
      if (!tokenMatches(suppliedToken)) {
        if (html) return renderIndex(res, token, panelFlags(), 403, "bad token");
        return json(res, 403, { error: "bad token" });
      }
      if (busy) {
        if (html) return renderIndex(res, token, panelFlags(), 409, "busy: " + busy);
        return json(res, 409, { error: "busy", busy, busyError });
      }
      const enabling = !state().enabled;
      busy = enabling ? "enabling" : "disabling";
      await applyInjection(enabling);
      return renderIndex(res, token, panelFlags(), 200, busyError);
    }

    if (req.method === "GET" && url.pathname === "/api/hosts/state") {
      if (!tokenMatches(suppliedToken)) return json(res, 403, { error: "bad token" });
      return json(res, 200, { ok: true, hosts: hostStatus(), slash: slashHostStatus(), busy, busyError });
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/host/slash") {
      if (!tokenMatches(suppliedToken)) {
        if (wantsHtml(req)) return renderIndex(res, token, panelFlags(), 403, "bad token");
        return json(res, 403, { error: "bad token" });
      }
      if (busy) {
        if (wantsHtml(req)) return renderIndex(res, token, panelFlags(), 409, "busy: " + busy);
        return json(res, 409, { error: "busy", busy, busyError });
      }
      busy = "host:slash";
      let slashError = "";
      try {
        const next = await setSlashHost(!slashHostStatus().enabled);
        // 宿主脚本缺失 / 启动失败时 ensure() 只记 lastError 不抛：把原因显示在面板错误行，
        // 否则开关会显示「开」而实际什么都没发生。
        if (next.lastError) slashError = next.lastError;
      } catch (error) {
        slashError = String((error && error.message) || error);
      } finally {
        busy = null;
      }
      renderIndex(res, token, panelFlags(), 200, slashError);
      return;
    }

    if ((req.method === "GET" || req.method === "POST") &&
        (url.pathname === "/api/host/skin" || url.pathname === "/api/host/dashboard")) {
      if (!tokenMatches(suppliedToken)) {
        if (wantsHtml(req)) return renderIndex(res, token, panelFlags(), 403, "bad token");
        return json(res, 403, { error: "bad token" });
      }
      if (busy) {
        if (wantsHtml(req)) return renderIndex(res, token, panelFlags(), 409, "busy: " + busy);
        return json(res, 409, { error: "busy", busy, busyError });
      }
      const name = url.pathname === "/api/host/skin" ? "skin" : "dashboard";
      busy = "host:" + name;
      let hostError = "";
      try {
        const current = hostStatus()[name];
        await setHost(name, !current.running);
      } catch (error) {
        hostError = String((error && error.message) || error);
      } finally {
        busy = null;
      }
      renderIndex(res, token, panelFlags(), 200, hostError);
      return;
    }

    return serveStatic(res, url.pathname);
  });

  return new Promise((resolve, reject) => {
    server.once("error", (error) => {
      if (error && error.code === "EADDRINUSE") resolve({ port, reused: true, close: () => {} });
      else reject(error);
    });
    server.listen(port, host, () => {
      console.log("codex-toolbox: http://" + host + ":" + port);
      const current = state();
      if (current.enabled) {
        busy = "enabling";
        setImmediate(() => { applyInjection(true, { startup: current.injected }); });
      } else if (!current.configOk) {
        busy = "disabling";
        setImmediate(() => { applyInjection(false); });
      }
      try {
        reconcileHosts();
        startHostWatchdog();
        reconcileSlashHost();
        startSlashWatchdog();
      } catch (error) {
        busyError = String((error && error.message) || error);
      }
      resolve({ port, close: () => server.close() });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(HERE, "index.mjs")) {
  start({})
    .then((handle) => {
      // 这个进程是「面板常驻进程」：插件被 magpie 卸载后要自己收摊，别留成僵尸。
      if (handle && typeof handle.close === "function") watchUninstall(handle.close);
    })
    .catch((error) => {
      console.error("codex-toolbox:", error && error.message);
      process.exit(1);
    });
}

export default {
  id: "magpie-codex-toolbox",
  // 面板由独立进程提供（ensureUiService 拉起的计划任务）。两点必须守住：
  // 1) 不要在这里 bind 端口：实测让宿主自己起这个服务，宿主会每 5~8 秒重启一次。
  // 2) 不要在这里做慢活：宿主用 stdin/stdout 跟 magpie 走 JSON-RPC，任何阻塞
  //    （同步 PowerShell、等端口）都会让 magpie 判宿主无响应并重启它。
  //    所以先立刻返回，再让慢活在后台跑完。
  server: async () => {
    setTimeout(() => { ensureUiService().catch(() => {}); }, 0);
    return {};
  }
};

// magpie 把插件列表写在 plugins.json 里；卸载插件时它不会通知我们，所以面板进程
// 自己定期看一眼：条目没了就收摊（关服务 + 删任务 + 退出），否则卸载后这个进程
// 会一直占着端口、继续提供旧代码，重装新版本时只能走 EADDRINUSE 的 reused 分支。
function pluginStillInstalled() {
  try {
    const file = path.join(os.homedir(), ".config", "magpie", "plugins.json");
    const list = JSON.parse(fs.readFileSync(file, "utf8")).plugins;
    if (!Array.isArray(list)) return true; // 读不懂就当还在，别把自己误杀
    const self = path.resolve(HERE).toLowerCase();
    return list.some((entry) => {
      const spec = String((entry && entry.spec) || "");
      if (!spec || /^(npm:|@|github:|git\+)/i.test(spec)) return false;
      const resolved = path.resolve(spec).toLowerCase();
      return resolved === self || resolved === path.dirname(self) || self.startsWith(resolved + path.sep);
    });
  } catch {
    return true;
  }
}

function watchUninstall(close) {
  const timer = setInterval(() => {
    if (pluginStillInstalled()) return;
    clearInterval(timer);
    try { removeUiServiceTask(); } catch {}
    try { close(); } catch {}
    process.exit(0);
  }, 10000);
  if (typeof timer.unref === "function") timer.unref();
}
