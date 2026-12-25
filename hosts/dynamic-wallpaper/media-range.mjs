import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveWallpaperFilePath } from "./catalog.mjs";

export const VIRTUAL_ORIGIN = "https://we-wallpaper.local";
const CHUNK_SIZE = 4 * 1024 * 1024;

const MIME_TYPES = {
  ".bmp": "image/bmp",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".m4a": "audio/mp4",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".ogv": "video/ogg",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wav": "audio/wav",
  ".wasm": "application/wasm",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml"
};

export function contentTypeFor(filePath) {
  return MIME_TYPES[path.win32.extname(filePath).toLowerCase()] || "application/octet-stream";
}

export function parseByteRange(rangeHeader, size) {
  if (!rangeHeader || !String(rangeHeader).trim()) return null;
  const match = /^\s*bytes\s*=\s*([^,]+)\s*$/i.exec(String(rangeHeader));
  if (!match) return { ok: false };
  const spec = match[1].trim();
  const dash = spec.indexOf("-");
  if (dash < 0) return { ok: false };
  const startText = spec.slice(0, dash).trim();
  const endText = spec.slice(dash + 1).trim();
  if (!startText && !endText) return { ok: false };
  let start;
  let end;
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isInteger(suffix) || suffix <= 0 || size <= 0) return { ok: false };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) return { ok: false };
    end = Math.min(end, size - 1);
  }
  return { ok: true, start, end };
}

export async function safeRealFileWithin(directory, relativePath) {
  const abs = resolveWallpaperFilePath(directory, relativePath);
  if (!abs) return null;
  try {
    const [realDir, realFile, stat] = await Promise.all([
      fsp.realpath(directory),
      fsp.realpath(abs),
      fsp.stat(abs)
    ]);
    if (!stat.isFile()) return null;
    const rel = path.win32.relative(realDir, realFile);
    if (rel.startsWith("..") || path.win32.isAbsolute(rel)) return null;
    return { path: realFile, size: stat.size };
  } catch {
    return null;
  }
}

export function buildRangePlan(size, rangeHeader, maxChunk = CHUNK_SIZE) {
  const parsed = parseByteRange(rangeHeader, size);
  if (parsed && !parsed.ok) return { status: 416, size, start: 0, end: 0, length: 0 };
  const requestedStart = parsed ? parsed.start : 0;
  const requestedEnd = parsed ? parsed.end : size - 1;
  const cappedEnd = Math.min(requestedEnd, requestedStart + maxChunk - 1);
  const isPartial = Boolean(parsed) || cappedEnd < size - 1;
  return {
    status: isPartial ? 206 : 200,
    size,
    start: requestedStart,
    end: cappedEnd,
    length: Math.max(0, cappedEnd - requestedStart + 1)
  };
}

export async function createFileFulfillParams(requestId, absolutePath, size, rangeHeader, extraHeaders = {}) {
  const plan = buildRangePlan(size, rangeHeader);
  if (plan.status === 416) {
    return {
      requestId,
      responseCode: 416,
      responseHeaders: [
        { name: "Content-Range", value: `bytes */${size}` },
        { name: "Content-Length", value: "0" },
        ...headersToPairs(extraHeaders)
      ]
    };
  }
  const buffer = Buffer.allocUnsafe(plan.length);
  if (plan.length > 0) {
    const handle = await fsp.open(absolutePath, "r");
    try {
      await handle.read(buffer, 0, plan.length, plan.start);
    } finally {
      await handle.close();
    }
  }
  const headers = {
    "Content-Type": contentTypeFor(absolutePath),
    "Content-Length": String(plan.length),
    "Accept-Ranges": "bytes",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": plan.status === 200 && plan.length === size ? "public, max-age=60" : "no-store",
    ...extraHeaders
  };
  if (plan.status === 206) headers["Content-Range"] = `bytes ${plan.start}-${plan.end}/${size}`;
  return {
    requestId,
    responseCode: plan.status,
    responseHeaders: headersToPairs(headers),
    body: buffer.toString("base64")
  };
}

export function buildInlineFulfillParams(requestId, status, contentType, bodyText, extraHeaders = {}) {
  return {
    requestId,
    responseCode: status,
    responseHeaders: headersToPairs({
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
      ...extraHeaders
    }),
    body: Buffer.from(String(bodyText), "utf8").toString("base64")
  };
}

function headersToPairs(headers) {
  return Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));
}

export function headerValue(requestHeaders, name) {
  if (!requestHeaders) return "";
  for (const key of Object.keys(requestHeaders)) {
    if (key.toLowerCase() === name.toLowerCase()) return String(requestHeaders[key] || "");
  }
  return "";
}

// 把 HTML/CSS 中引用的相对资源路径归一化为项目根相对路径，越界的返回 null。
export function normalizeProjectRelativePath(entryRelativePath, referencePath) {
  if (!referencePath || typeof referencePath !== "string") return null;
  const clean = referencePath.trim();
  if (!clean || clean.startsWith("#") || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(clean) || clean.startsWith("data:")) return null;
  const withoutHash = clean.split("#")[0].split("?")[0];
  let decoded = withoutHash;
  try { decoded = decodeURIComponent(withoutHash); } catch { /* 保留原文 */ }
  const baseDir = path.posix.dirname(String(entryRelativePath || "index.html").replaceAll("\\", "/"));
  const joined = path.posix.normalize(path.posix.join(baseDir === "." ? "" : baseDir, decoded.replaceAll("\\", "/")));
  if (!joined || joined.startsWith("../") || joined === ".." || joined.startsWith("/")) return null;
  return joined;
}

export function assetVirtualUrl(projectId, projectRelativePath) {
  const encodedPath = projectRelativePath.split("/").map(encodeURIComponent).join("/");
  return `${VIRTUAL_ORIGIN}/asset/${encodeURIComponent(projectId)}/${encodedPath}`;
}

// 解析 https://we-wallpaper.local/... 虚拟 URL 并定位到已授权项目目录内的真实文件。
export async function resolveVirtualRequest(urlText, deps) {
  let url;
  try { url = new URL(urlText); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "we-wallpaper.local") return null;
  const parts = url.pathname.split("/").filter(Boolean).map((seg) => {
    try { return decodeURIComponent(seg); } catch { return seg; }
  });
  const kind = parts[0];
  const projectId = parts[1];
  if (!kind || !projectId) return null;
  const project = await deps.getProject(projectId);
  if (!project) return null;
  let relativePath = null;
  if (kind === "preview" && project.previewRelativePath) relativePath = project.previewRelativePath;
  else if (kind === "play") relativePath = project.entryRelativePath;
  else if (kind === "asset" && parts.length > 2) relativePath = parts.slice(2).join("/");
  if (!relativePath) return null;
  const file = await safeRealFileWithin(project.directory, relativePath);
  return file ? { project, relativePath, file } : null;
}
