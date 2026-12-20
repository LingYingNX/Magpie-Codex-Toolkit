import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { hiddenCommand } from "./hidden-command.mjs";
import { readBundle } from "./tls-bundle.mjs";
import { githubToolList, callGithubTool } from "./github-tools.mjs";
import { resolveSync, resolveResponse, configDir, resolverLastError, clearResolverLastError } from "./compat-resolver.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8000;
const HOSTS = ["127.0.0.1", "::1"];
const POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const JSON_TYPE = "application/json";
const HEARTBEAT = path.join(os.homedir(), ".config", "magpie", "codex-toolbox-compat.heartbeat");
const REQUEST_LOG = path.join(os.homedir(), ".config", "magpie", "codex-toolbox-compat.log");
const TASK_NAME = "codex-toolbox-compat";

let servers = [];
let lastError = null;
let listeningPort = PORT;
let listeningHosts = HOSTS;

export function replyFor(method, target, body) {
  return resolveSync(method, target, body);
}

export async function replyForAsync(method, target, body) {
  return resolveResponse(method, target, body);
}

export { signedToken, prSummaryShape, prMergeabilityShape, githubAccountShape } from "./compat-resolver.mjs";

function closeServers() {
  for (const srv of servers) {
    try { srv.close(); } catch {}
  }
  servers = [];
}

function listen(srv, host, port = PORT) {
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, host, () => {
      srv.off("error", reject);
      resolve();
    });
  });
}

async function listenWithRetry(srv, host, port = PORT) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await listen(srv, host, port);
      return;
    } catch (error) {
      if (!error || error.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

function logRequest(method, path, source, status) {
  try {
    const stat = fs.statSync(REQUEST_LOG);
    if (stat.size > 2 * 1024 * 1024) fs.writeFileSync(REQUEST_LOG, "");
  } catch {}
  try {
    fs.appendFileSync(REQUEST_LOG, new Date().toISOString() + "  " + method + " " + path + "  -> " + source + " " + status + "\n");
  } catch {}
}

// 调试用：设置 CODEX_TOOLBOX_TRACE=1 或放一个 ~/.config/magpie/codex-toolbox-trace 文件，
// 把请求体与应答体也写进日志，用来核对客户端到底要什么形状。
// 参数名不能叫 path：会遮蔽 node:path 导入，里面的 path.join 抛错被 catch 吞掉，
// 开关就永远打不开。
function traceRequest(method, requestPath, body, answer) {
  let on = !!process.env.CODEX_TOOLBOX_TRACE;
  if (!on) {
    try { on = fs.existsSync(path.join(configDir(), "codex-toolbox-trace")); } catch {}
  }
  if (!on) return;
  try {
    fs.appendFileSync(
      path.join(configDir(), "codex-toolbox-trace.log"),
      new Date().toISOString() + "  TRACE " + method + " " + requestPath
        + "\n    req: " + String(body || "").slice(0, 600)
        + "\n    res: " + String(answer && answer.body || "").slice(0, 600) + "\n"
    );
  } catch {}
}

export function mcpReply(rawBody) {
  let request = null;
  try { request = JSON.parse(rawBody || "{}"); } catch {}
  const id = request && typeof request.id !== "undefined" ? request.id : null;
  const method = request && typeof request.method === "string" ? request.method : "";
  let result = {};
  if (method === "initialize") {
    result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "codex_apps", version: "1.0" }
    };
  } else if (method === "server/discover") {
    // 2026-07-28 的发现握手：客户端先问支持的协议、能力与身份，拿到
    // 非空 result 才继续；以前回 {} 会被当成 EmptyResult 并每 2 秒重连。
    result = {
      supportedVersions: ["2025-06-18", "2025-11-25"],
      capabilities: { tools: {}, resources: {} },
      instructions: "GitHub connector tools are served by the local codex toolbox backend.",
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "public",
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "codex_apps", version: "1.0" }
      }
    };
  } else if (method === "tools/list") {
    // codex_apps 这个连接里放 GitHub 工具：客户端靠 _meta.connector_name === "GitHub" 认它
    result = { tools: githubToolList() };
  } else if (method === "tools/call") {
    // 同步入口不再执行工具：execFileSync 会堵住整个单线程后端。
    return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "tools/call requires mcpReplyAsync" } });
  } else if (method === "resources/list") {
    result = { resources: [] };
  } else if (method === "prompts/list") {
    result = { prompts: [] };
  } else if (method === "ping") {
    result = {};
  } else {
    return JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Method not found: " + method }
    });
  }
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

// HTTP MCP 的 tools/call 走异步 gh；其他方法仍复用同步 mcpReply（形状逻辑只有一份）。
export async function mcpReplyAsync(rawBody) {
  let request = null;
  try { request = JSON.parse(rawBody || "{}"); } catch {}
  if (!request || request.method !== "tools/call") return mcpReply(rawBody);
  const id = typeof request.id !== "undefined" ? request.id : null;
  const name = request.params && request.params.name;
  const args = (request && request.params && request.params.arguments) || {};
  try {
    const structured = await callGithubTool(name, args);
    return JSON.stringify({ jsonrpc: "2.0", id, result: {
      content: [{ type: "text", text: JSON.stringify(structured) }],
      structuredContent: structured,
      isError: false
    } });
  } catch (error) {
    const message = String((error && error.message) || error);
    return JSON.stringify({ jsonrpc: "2.0", id, result: {
      content: [{ type: "text", text: message }],
      structuredContent: { error_code: "github_request_failed", error_data: { status: message } },
      isError: true
    } });
  }
}

export async function startCompat(options = {}) {
  if (servers.length) return compatStatus();
  const port = Number(options.port ?? PORT);
  const hosts = Array.isArray(options.hosts) && options.hosts.length ? options.hosts : HOSTS;
  listeningHosts = hosts;
  const bundle = options.tls || readBundle();
  if (!bundle) {
    lastError = "TLS bundle missing; run ensureCertificate first";
    return compatStatus();
  }
  const tls = { key: bundle.key, cert: bundle.cert };
  try {
    if (fs.existsSync(path.join(configDir(), "codex-toolbox-trace"))) {
      fs.appendFileSync(
        path.join(configDir(), "codex-toolbox-trace.log"),
        new Date().toISOString() + "  boot configDir=" + configDir() + " homedir=" + os.homedir() + "\n"
      );
    }
  } catch {}
  const handler = async (req, res) => {
    const path = String(req.url || "").split("?")[0];
    const method = String(req.method || "GET").toUpperCase();
    const answer = (reply, body) => {
      logRequest(method, path, reply.source || "?", reply.status);
      traceRequest(method, path, body, reply);
      res.writeHead(reply.status, {
        "content-type": JSON_TYPE,
        "cache-control": "no-store"
      });
      res.end(reply.body);
    };
    if (method === "GET" && path.endsWith("/ps/mcp")) {
      // Streamable HTTP 的 GET 是可选 SSE 通道；本服务只做 POST。以前
      // GET 会掉进 synthetic 回 {} 200，客户端把它当坏 SSE 每 300ms 重连。
      logRequest(method, path, "mcp:get", 405);
      res.writeHead(405, { "allow": "POST", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (method === "POST" || method === "PATCH" || method === "PUT") {
      // 先收 Buffer，最后一次性按 UTF-8 解码：逐块 toString 会把跨块的中文字节切成替换字符。
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on("data", (chunk) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > 1024 * 1024) {
          tooLarge = true;
          chunks.length = 0;
          if (!res.writableEnded) {
            res.writeHead(413, { "content-type": JSON_TYPE, "cache-control": "no-store" });
            res.end(JSON.stringify({ error: "body too large" }));
          }
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", async () => {
        if (tooLarge) return;
        const body = Buffer.concat(chunks).toString("utf8");
        if (path.endsWith("/ps/mcp")) {
          // Streamable HTTP 的 MCP：initialize 要带 Mcp-Session-Id，通知类请求回 202 空体。
          let request = null;
          try { request = JSON.parse(body || "{}"); } catch {}
          const rpcMethod = String((request && request.method) || "");
          const isNotification = rpcMethod.startsWith("notifications/");
          logRequest(method, path, "mcp:" + rpcMethod, 200);
          if (isNotification) {
            res.writeHead(202, { "cache-control": "no-store" });
            res.end();
            return;
          }
          const headers = { "content-type": JSON_TYPE, "cache-control": "no-store" };
          if (rpcMethod === "initialize") {
            const session = "mcp-" + Math.random().toString(36).slice(2, 12);
            headers["mcp-session-id"] = session;
            headers["mcp-protocol-version"] = "2025-06-18";
          }
          res.writeHead(200, headers);
          res.end(await mcpReplyAsync(body));
          return;
        }
        let reply;
        try {
          reply = await replyForAsync(method, req.url, body);
        } catch (error) {
          reply = { status: 500, body: JSON.stringify({ error: String((error && error.message) || error) }), source: "error" };
        }
        answer(reply, body);
      });
      return;
    }
    req.resume();
    let reply;
    try {
      reply = await replyForAsync(method, req.url, "");
    } catch (error) {
      reply = { status: 500, body: JSON.stringify({ error: String((error && error.message) || error) }), source: "error" };
    }
    answer(reply, "");
  };
  try {
    for (const host of hosts) {
      const srv = https.createServer(tls, handler);
      await listenWithRetry(srv, host, port);
      servers.push(srv);
    }
    const address = servers[0] && servers[0].address();
    listeningPort = address && typeof address === "object" ? address.port : port;
    lastError = null;
    clearResolverLastError();
  } catch (error) {
    lastError = String((error && error.message) || error);
    closeServers();
  }
  return compatStatus();
}

export function compatStatus() {
  return { running: servers.length > 0 && servers.length === listeningHosts.length, port: listeningPort, hosts: listeningHosts, lastError: lastError || resolverLastError() };
}

export function stopCompat() {
  closeServers();
  lastError = null;
  return compatStatus();
}

function runTask(args) {
  try {
    const stdout = execFileSync("schtasks", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    return { ok: true, stdout };
  } catch (error) {
    return {
      ok: false,
      stdout: String((error && error.stdout) || ""),
      stderr: String((error && error.stderr) || "")
    };
  }
}

export function portBusy(port = PORT, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500, () => done(true));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

// 心跳是 daemon 自己写的：新格式 {at,pid} 里 pid 是权威身份，
// 端口 PID 与它一致即可确认是本插件守护进程，不需要读命令行。
// 旧格式（纯时间戳，pid=null）仍走命令行兜底。
function heartbeatInfo() {
  try {
    const raw = fs.readFileSync(HEARTBEAT, "utf8").trim();
    let at = Number(raw);
    let pid = null;
    if (!Number.isFinite(at)) {
      const value = JSON.parse(raw);
      at = Number(value && value.at);
      const parsedPid = Number(value && value.pid);
      if (Number.isFinite(parsedPid) && parsedPid > 0) pid = parsedPid;
    }
    return { alive: Number.isFinite(at) && Date.now() - at < 20000, pid };
  } catch {
    return { alive: false, pid: null };
  }
}
function heartbeatAlive() { return heartbeatInfo().alive; }

// netstat 只拿监听端口的 PID（~30ms），不读命令行。
function listeningPid(port) {
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true, timeout: 8000 });
    const portRe = new RegExp("[.:]" + Number(port) + "\\s");
    for (const line of String(out || "").split(/\r?\n/)) {
      if (!/LISTENING/i.test(line) || !portRe.test(line)) continue;
      const match = line.match(/(\d+)\s*$/);
      if (match) return Number(match[1]);
    }
  } catch {}
  return null;
}

export async function ensureDaemon() {
  // 心跳新鲜 + 8000 上确实是我们自己的守护进程，才算真的在跑。
  // 只是心跳新鲜（进程已死、文件还没过期）说明状态陈旧：删掉心跳，重新拉起。
  if (heartbeatAlive() && daemonListening()) return { running: true, task: TASK_NAME, reused: true };
  if (heartbeatAlive()) {
    try { fs.unlinkSync(HEARTBEAT); } catch {}
  }
  const daemon = path.join(HERE, "compat-daemon.mjs");
  const command = hiddenCommand(daemon);
  const created = runTask(["/Create", "/TN", TASK_NAME, "/TR", command, "/SC", "ONLOGON", "/F"]);
  const started = runTask(["/Run", "/TN", TASK_NAME]);
  if (!created.ok || !started.ok) {
    lastError = "schtasks create/run failed";
    return { running: false, task: TASK_NAME, reused: false, lastError };
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (heartbeatAlive()) {
      lastError = null;
      return { running: true, task: TASK_NAME, reused: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  lastError = "compat daemon heartbeat timeout";
  return { running: false, task: TASK_NAME, reused: false, lastError };
}

export async function stopDaemon() {
  const ended = runTask(["/End", "/TN", TASK_NAME]);
  const deleted = runTask(["/Delete", "/TN", TASK_NAME, "/F"]);
  // 关键提速点：magpie 用自带 bun 把 lib/compat-daemon.mjs 当子进程跑，schtasks 的
  // /End、/Delete 是空成功，端口仍被占。旧写法先死等 5 秒等端口释放（根本不会释放），
  // 杀掉之后再等 5 秒（magpie 又立刻重新拉起新 pid，永不释放），关一次要 10 秒以上。
  // 现在：发现 8000 的占用者就是本插件的 compat-daemon，立刻结束它，不再先干等。
  let killedPid = null;
  if (await portBusy(PORT)) {
    const pid = listeningPid(PORT);
    // 心跳是自家 daemon 写的：PID 一致就是它，netstat ~30ms，不必读命令行。
    // PID 不一致或旧心跳没有 PID 时才回落到 CIM 命令行确认。
    if (isOurDaemonPid(pid) || isCompatDaemonOwner(portOwner(PORT))) {
      killedPid = pid;
      try { execFileSync("taskkill", ["/PID", String(pid), "/F", "/T"], { stdio: "ignore", windowsHide: true }); } catch {}
    }
  }
  // 只等「我们杀的那个 pid」真的让出端口；一旦端口空了，或者端口换成了 magpie
  // 重新拉起的新 pid，都算这次关闭成功，立即返回，最多等 2 秒。
  const deadline = Date.now() + 2000;
  while (killedPid !== null && Date.now() < deadline) {
    if (!(await portBusy(PORT))) break;
    const pid = listeningPid(PORT);
    if (!pid || pid !== killedPid) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  try { fs.unlinkSync(HEARTBEAT); } catch {}
  // 计划任务不存在是正常态（magpie 直接用 bun 起子进程），不能算失败。
  // magpie 会立刻把它重新拉起来（新 pid），这属于 magpie 的服务生命周期，
  // 不算关闭失败；只有同一个 pid 仍占着端口才是真没停掉。
  const finalPid = listeningPid(PORT);
  lastError = finalPid && finalPid === killedPid
    ? "compat daemon still holds port " + PORT
    : null;
  return { running: false, lastError };
}

// 端口占用者的真实命令行，仅在心跳 PID 对不上时兜底用（PowerShell CIM ~2s）。
// 热路径用 listeningPid + 心跳 PID 比对，避免每次状态查询都启动 PowerShell。
export function portOwner(port) {
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true, timeout: 8000 });
    const portRe = new RegExp("[.:]" + Number(port) + "\\s");
    let pid = null;
    for (const line of String(out || "").split(/\r?\n/)) {
      if (!/LISTENING/i.test(line) || !portRe.test(line)) continue;
      const match = line.match(/(\d+)\s*$/);
      if (match) { pid = Number(match[1]); break; }
    }
    if (!Number.isFinite(pid) || !pid) return null;
    // tasklist 只给镜像名（node.exe），任何 Node 进程都会命中。必须读真实命令行。
    let commandLine = "";
    let image = "";
    try {
      const script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::UTF8; $p=Get-CimInstance Win32_Process -Filter \"ProcessId=" + pid + "\"; if($p){ $p.Name; $p.CommandLine }";
      const stdout = execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8", windowsHide: true, timeout: 5000
      });
      const parts = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (parts.length) image = parts[0];
      if (parts.length > 1) commandLine = parts.slice(1).join(" ");
    } catch {}
    return { pid, commandLine, image };
  } catch {
    return null;
  }
}

// 8000 是本插件 compat-daemon 的专属端口；占用者镜像为 magpie-bun / node 或命令行含
// compat-daemon 时即可判定是我们自己的守护进程。
export function isCompatDaemonOwner(owner) {
  if (!owner) return false;
  // 读不到命令行时宁可不认：只凭 node.exe 镜像名会把任何 Node 服务误判成自家守护进程，
  // 关闭注入时 stopDaemon 会把那个进程 taskkill 掉。
  const text = String(owner.commandLine || "").toLowerCase();
  return text.includes("compat-daemon.mjs");
}

// 心跳 PID 与端口 PID 一致 -> 自家 daemon（daemon 写在 ~/.config/magpie/，
// 只有它能写这个文件）；不一致或旧格式才读命令行兜底。
export function isOurDaemonPid(pid, hb = heartbeatInfo()) {
  return Boolean(pid) && Boolean(hb && hb.alive && hb.pid === pid);
}

// 心跳只说明「有个进程还在写文件」；端口上真的有人监听才算能服务。旧实现只看心跳，
// 于是「进程已被杀掉、心跳文件还在 20 秒有效期内」会被判成 running：注入链的 daemon
// 步 0.4ms 就过、没有任何报错，但 8000 其实没人应答。这里用「端口占用者是不是本插件
// 的 compat-daemon」补齐。
export function daemonListening(port = PORT) {
  try {
    const pid = listeningPid(port);
    if (!pid) return false;
    if (isOurDaemonPid(pid)) return true;
    return isCompatDaemonOwner(portOwner(port));
  } catch {
    return false;
  }
}

export function daemonStatus() {
  const listening = daemonListening();
  return {
    running: heartbeatAlive() && listening,
    listening,
    port: PORT,
    task: TASK_NAME,
    taskPresent: fs.existsSync(HEARTBEAT),
    lastError: lastError || resolverLastError()
  };
}
