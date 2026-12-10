import assert from "node:assert/strict";
import test from "node:test";

import { isCompatDaemonOwner, isOurDaemonPid, mcpReplyAsync } from "../lib/chatgpt-compat.mjs";
import { callGithubTool } from "../lib/github-tools.mjs";

test("端口占用者只有带真实命令行才被认作自家守护进程", () => {
  assert.equal(isCompatDaemonOwner(null), false);
  // tasklist 的镜像名形式：绝不能认，否则关闭注入会杀掉别的 Node 服务。
  assert.equal(isCompatDaemonOwner({ pid: 1, commandLine: "", image: "node.exe" }), false);
  assert.equal(isCompatDaemonOwner({ pid: 1, commandLine: "node.exe", image: "node.exe" }), false);
  assert.equal(isCompatDaemonOwner({
    pid: 1,
    commandLine: '"node.exe"  "E:\\codex工具箱\\lib\\compat-daemon.mjs"',
    image: "node.exe"
  }), true);
});

test("心跳 PID 对上端口占用者才算自家守护进程", () => {
  const now = Date.now();
  assert.equal(isOurDaemonPid(14424, { alive: true, pid: 14424 }), true);
  assert.equal(isOurDaemonPid(14424, { alive: true, pid: 999 }), false, "PID 不符不能认");
  assert.equal(isOurDaemonPid(14424, { alive: false, pid: 14424 }), false, "心跳过期不能认");
  assert.equal(isOurDaemonPid(null, { alive: true, pid: 14424 }), false, "端口没人监听不能认");
  assert.equal(isOurDaemonPid(14424, { alive: true, pid: null }), false, "旧心跳无 PID 走命令行兜底");
});

test("GitHub download 工具拒绝 GitHub API 之外的主机", async () => {
  await assert.rejects(
    callGithubTool("github.download_user_content", { url: "https://evil.example/token" }),
    /only api.github.com/
  );
});

test("mcpReplyAsync 把非 tools/call 方法交回同步实现", async () => {
  const raw = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" });
  const reply = JSON.parse(await mcpReplyAsync(raw));
  assert.equal(reply.id, 7);
  assert.ok(reply.result && typeof reply.result === "object");
});
