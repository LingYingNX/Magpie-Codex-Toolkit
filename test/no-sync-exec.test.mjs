import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 单线程后端（HTTPS :8000 / MCP tools/call）上做同步子进程会堵死事件循环。
const REQUEST_PATH_MODULES = [
  "index.mjs",
  "lib/github-tools.mjs",
  "lib/chatgpt-compat.mjs",
  "lib/compat-resolver.mjs",
  "lib/github-mcp.mjs",
];
const SYNC_EXEC = /\b(execFileSync|execSync|spawnSync)\b/;

export function findSyncExec(text) {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "));
  return noBlock
    .split(/\r?\n/)
    .map((line, index) => ({ line, no: index + 1 }))
    .filter(({ line }) => !line.trim().startsWith("//") && SYNC_EXEC.test(line));
}

test("检测逻辑命中真实同步调用、忽略注释", () => {
  assert.equal(findSyncExec('const x = execFileSync("gh", a);').length, 1);
  assert.equal(findSyncExec("// 旧写法用 execFileSync 会堵死后端").length, 0);
  assert.equal(findSyncExec("/* execSync 已废弃 */\nconst y = 1;").length, 0);
});

test("单线程请求路径模块不含同步子进程（改用 ghAsync / execFile）", () => {
  for (const rel of REQUEST_PATH_MODULES) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const { line, no } of findSyncExec(text)) {
      assert.fail(`${rel}:${no} 用了同步子进程「${line.trim()}」——请求路径必须改用 ghAsync / execFile 异步版本，否则堵死单线程后端`);
    }
  }
});
