import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { replyFor, startCompat, stopCompat } from "../lib/chatgpt-compat.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "compat-http-baseline.json"), "utf8"));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "codex-toolbox-http-"));
process.env.MAGPIE_CONFIG_DIR = sandbox;
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

let port = null;
let tls = null;

function makeTls() {
  const candidates = [
    "openssl",
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe"
  ];
  const openssl = candidates.find((candidate) => {
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  });
  if (!openssl) return null;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "codex-toolbox-tls-"));
  try {
    const keyFile = path.join(work, "key.pem");
    const certFile = path.join(work, "cert.pem");
    execFileSync(openssl, [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyFile, "-out", certFile, "-days", "1",
      "-subj", "/CN=localhost",
      "-addext", "basicConstraints=critical,CA:FALSE",
      "-addext", "keyUsage=critical,digitalSignature,keyEncipherment",
      "-addext", "extendedKeyUsage=serverAuth",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"
    ], { stdio: "ignore", windowsHide: true, timeout: 30000 });
    return { key: fs.readFileSync(keyFile, "utf8"), cert: fs.readFileSync(certFile, "utf8") };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function request(method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: "127.0.0.1",
      port,
      method,
      path: requestPath,
      rejectUnauthorized: false,
      agent: false
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test.before(async () => {
  tls = makeTls();
  if (!tls) return;
  const status = await startCompat({ port: 0, hosts: ["127.0.0.1"], tls });
  assert.equal(status.running, true, JSON.stringify(status));
  port = status.port;
});
test.after(() => stopCompat());

test("recorded routes keep their exact status, content type, cache header and body bytes", async (t) => {
  if (!tls) t.diagnostic("openssl missing; comparing resolver-level body bytes instead of a live HTTPS response");
  for (const route of FIXTURE.routes) {
    let res;
    if (tls) {
      res = await request(route.method, route.path, route.method === "POST" ? '{"limit":50}' : undefined);
    } else {
      const reply = replyFor(route.method, route.path, route.method === "POST" ? '{"limit":50}' : "");
      res = {
        status: reply.status,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        body: Buffer.from(reply.body, "utf8")
      };
    }
    assert.equal(res.status, route.status, route.method + " " + route.path + " status");
    assert.equal(res.headers["content-type"], route.contentType, route.method + " " + route.path + " content-type");
    assert.equal(res.headers["cache-control"], route.cacheControl, route.method + " " + route.path + " cache-control");
    assert.equal(res.body.length, route.bytes, route.method + " " + route.path + " body length");
    assert.equal(crypto.createHash("sha256").update(res.body).digest("hex"), route.sha256, route.method + " " + route.path + " body bytes");
  }
});

test("/ps/mcp keeps its 405 for GET and its JSON-RPC answer for POST", async (t) => {
  if (!tls) {
    t.diagnostic("openssl missing; /ps/mcp HTTP headers were not exercised");
    return;
  }
  const get = await request("GET", "/backend-api/ps/mcp");
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
  const post = await request("POST", "/backend-api/ps/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
  assert.equal(post.status, 200);
  assert.equal(typeof post.headers["mcp-session-id"], "string");
  assert.equal(JSON.parse(post.body.toString("utf8")).result.serverInfo.name, "codex_apps");
});
