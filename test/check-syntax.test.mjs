import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectJsFiles, checkFile } from "../tools/check-syntax.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("collectJsFiles 覆盖曾被手抄清单漏掉的源码", () => {
  const files = collectJsFiles(ROOT).map((file) => path.relative(ROOT, file).replace(/\\/g, "/"));
  for (const rel of [
    "lib/github-tools.mjs",
    "lib/github-mcp.mjs",
    "hosts/tokenlens/standalone/tokenlens-host.mjs",
    "tools/extract-api-shapes.mjs",
  ]) {
    assert.ok(files.includes(rel), `${rel} 应被语法检查覆盖`);
  }
  assert.ok(!files.some((file) => file.startsWith("node_modules/")), "node_modules 必须跳过");
});

test("checkFile 拦截语法错误、放行合法文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-check-"));
  const bad = path.join(dir, "bad.mjs");
  fs.writeFileSync(bad, "const = 1\n");
  assert.ok(checkFile(bad), "坏文件必须报错");
  const good = path.join(dir, "good.mjs");
  fs.writeFileSync(good, "const x = 1;\n");
  assert.equal(checkFile(good), null, "合法文件必须通过");
  fs.rmSync(dir, { recursive: true, force: true });
});
