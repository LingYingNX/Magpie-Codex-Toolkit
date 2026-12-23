import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readBundle } from "./tls-bundle.mjs";
import { githubToolList, callGithubTool } from "./github-tools.mjs";
import { resolveSync, resolveResponse, configDir, resolverLastError, clearResolverLastError } from "./compat-resolver.mjs";

import { DAEMON_PORT as PORT } from "./daemon-lifecycle.mjs";
export { daemonStatus, daemonListening, ensureDaemon, stopDaemon, portBusy, portOwner, isCompatDaemonOwner, isOurDaemonPid } from "./daemon-lifecycle.mjs";
const HOSTS = ["127.0.0.1", "::1"];
const JSON_TYPE = "application/json";
const REQUEST_LOG = path.join(os.homedir(), ".config", "magpie", "codex-toolbox-compat.log");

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
  return { running: servers.length > 0 && servers.length === listeningHosts.length && servers.every((server) => server.listening), port: listeningPort, hosts: listeningHosts, lastError: lastError || resolverLastError() };
}

export function stopCompat() {
  closeServers();
  lastError = null;
  return compatStatus();
}
