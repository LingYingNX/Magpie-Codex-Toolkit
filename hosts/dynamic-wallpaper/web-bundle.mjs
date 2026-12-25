import path from "node:path";
import { normalizeProjectRelativePath, assetVirtualUrl } from "./media-range.mjs";
import { WEB_EXTENSIONS } from "./catalog.mjs";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_SINGLE_SCRIPT_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_SCRIPT_BYTES = 16 * 1024 * 1024;

function isNonExecutableScript(attrs) {
  const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs || "");
  const type = (typeMatch ? (typeMatch[1] || typeMatch[2] || typeMatch[3] || "") : "").trim().toLowerCase();
  if (!type) return false;
  if (type === "module" || type === "text/javascript" || type === "application/javascript" || type === "text/ecmascript" || type === "application/x-javascript") return false;
  return true;
}

function escapeInlineScriptText(code) {
  return String(code).replace(/<\/script/gi, "<\\/script");
}

export function rewriteCssUrls(cssText, baseRelativePath, projectId) {
  return String(cssText).replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (match, _quote, ref) => {
    const rel = normalizeProjectRelativePath(baseRelativePath, ref);
    if (!rel) return match;
    return `url("${assetVirtualUrl(projectId, rel)}")`;
  });
}

/**
 * 把 Wallpaper Engine 网页壁纸打包为沙箱 iframe HTML + 有序脚本队列。
 * 脚本通过宿主在 iframe 默认上下文按序执行，绕开页面 script-src 对 <script src> 的限制。
 */
export async function buildWallpaperWebBundle(project, readTextFile) {
  const entry = project.entryRelativePath;
  const ext = path.posix.extname(entry.replaceAll("\\", "/")).toLowerCase();
  if (!WEB_EXTENSIONS.has(ext)) throw new Error("入口不是 HTML 文件");
  let html = (await readTextFile(project, entry, MAX_HTML_BYTES)).replace(/^\uFEFF/, "");
  const queue = [];
  let totalScriptBytes = 0;
  // HTML 注释内的 script 标签不能替换为执行槽，否则注释里未启用的脚本会被当成待执行脚本。
  const comments = [];
  html = html.replace(/<!--[\s\S]*?-->/g, (m) => {
    comments.push(m);
    return `\u0000COMMENT_${comments.length - 1}\u0000`;
  });

  const addCode = (code, label) => {
    const text = String(code);
    totalScriptBytes += Buffer.byteLength(text, "utf8");
    if (totalScriptBytes > MAX_TOTAL_SCRIPT_BYTES) throw new Error("网页壁纸脚本总大小超过 16MB 限制");
    queue.push({ code: text, label });
    return queue.length - 1;
  };

  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const href = hrefMatch ? (hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || "") : "";
    const rel = normalizeProjectRelativePath(entry, href);
    if (!rel) return "";
    return `<link rel="stylesheet" href="${assetVirtualUrl(project.id, rel)}">`;
  });

  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_full, attrs, inner) => {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs || "");
    const src = srcMatch ? (srcMatch[1] || srcMatch[2] || srcMatch[3] || "") : "";
    if (isNonExecutableScript(attrs)) {
      return src ? "" : `<script${attrs}>${escapeInlineScriptText(inner)}</script>`;
    }
    if (src) {
      const index = queue.length;
      queue.push({ external: src, label: src });
      return `<script data-codex-dyn-slot="${index}"></script>`;
    }
    if (!String(inner || "").trim()) return "";
    const index = addCode(inner, `${entry}#inline`);
    return `<script data-codex-dyn-slot="${index}"></script>`;
  });

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (!item.external) continue;
    const rel = normalizeProjectRelativePath(entry, item.external);
    if (!rel) {
      queue[i] = { code: "", label: item.label };
      continue;
    }
    let code = "";
    try {
      code = await readTextFile(project, rel, MAX_SINGLE_SCRIPT_BYTES);
    } catch (error) {
      code = `console.warn("[codex-dyn] script missing", ${JSON.stringify(rel)}, ${JSON.stringify(String(error?.message || error))});`;
    }
    queue[i] = { code, label: item.label };
  }

  html = html.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_full, css) =>
    `<style>${rewriteCssUrls(css, entry, project.id).replace(/<\/style/gi, "<\\/style")}</style>`
  );
  html = html.replace(/\b(src|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (full, attr, dq, sq) => {
    if (attr.toLowerCase() === "src" && full.includes("data-codex-dyn-slot")) return full;
    const val = dq !== undefined ? dq : sq;
    const rel = normalizeProjectRelativePath(entry, val);
    if (!rel) return full;
    return `${attr}="${assetVirtualUrl(project.id, rel)}"`;
  });

  html = html.replace(/\u0000COMMENT_(\d+)\u0000/g, (_m, i) => comments[Number(i)] || "");

  const bridgeScript = [
    "window.wallpaperPropertyListener = window.wallpaperPropertyListener || {",
    "  applyUserProperties: function(){},",
    "  setPaused: function(){},",
    "  setAudioVolume: function(){},",
    "  setVideoProperties: function(){}",
    "};",
    "window.__wallpaperProjectProperties = window.__wallpaperProjectProperties || {};"
  ].join("\n");

  return {
    html,
    scripts: queue.map((q) => ({ code: q.code, label: q.label })),
    bridgeScript
  };
}
