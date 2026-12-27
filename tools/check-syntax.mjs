import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 语法检查的唯一真源是文件系统：扫描全部 .mjs/.js，杜绝手抄清单漏掉新文件。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".git", ".serena", "qa"]);
const EXT = new Set([".mjs", ".js"]);

export function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, out);
    else if (EXT.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

export function checkFile(file) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status === 0) return null;
  return String(result.stderr || `exit ${result.status}`).trim();
}

function main() {
  const files = collectJsFiles(ROOT).sort();
  let failed = 0;
  for (const file of files) {
    const error = checkFile(file);
    if (error) {
      failed += 1;
      console.error(`\n✖ ${path.relative(ROOT, file)}\n${error}`);
    }
  }
  if (failed) {
    console.error(`\n${failed} file(s) failed syntax check`);
    process.exit(1);
  }
  console.log(`syntax ok: ${files.length} files`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
