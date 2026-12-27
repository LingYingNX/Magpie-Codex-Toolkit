import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 注入到 Codex 渲染器的源码靠自带 version 让宿主判定「已在内存的旧实例可复用」。
// 改了源码忘了抬 version，宿主就 resume 旧实例、新代码永不生效——这里用内容哈希基线把这条堵死。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "test", "injected-versions.json");
export const RENDERERS = [
  "lib/unlock.js",
  "lib/slash-skills.js",
  "hosts/skin/skin.js",
  "hosts/skin/dynamic-wallpaper.js",
  "hosts/tokenlens/tokenlens.js",
];
const VERSION_PATTERNS = [
  /\bconst\s+codexPlusUsageVersion\s*=\s*(\d+)/,
  /\b(?:var|const)\s+VERSION\s*=\s*"?([\w.]+)"?/,
];

export function readVersion(text) {
  for (const pattern of VERSION_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

export function sha256(text) {
  // 行尾归一化：git checkout 在 autocrlf 下会写成 CRLF，不能让行尾差异污染内容哈希。
  return crypto.createHash("sha256").update(text.replace(/\r\n?/g, "\n")).digest("hex");
}

export function snapshot() {
  const map = {};
  for (const rel of RENDERERS) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const version = readVersion(text);
    if (!version) throw new Error(`${rel} 找不到版本常量`);
    map[rel] = { version, hash: sha256(text) };
  }
  return map;
}

function update() {
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); } catch { /* 首次生成 */ }
  const next = snapshot();
  for (const rel of RENDERERS) {
    const prev = previous[rel];
    if (prev && prev.version === next[rel].version && prev.hash !== next[rel].hash) {
      throw new Error(`${rel} 内容变了但版本号仍是 ${prev.version}：先抬 VERSION 再运行 --update`);
    }
  }
  fs.writeFileSync(MANIFEST, JSON.stringify(next, null, 2) + "\n");
  console.log(`stamped ${RENDERERS.length} injected renderers`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--update")) update();
  else console.log(JSON.stringify(snapshot(), null, 2));
}
