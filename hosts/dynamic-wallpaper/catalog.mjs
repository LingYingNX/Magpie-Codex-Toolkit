import fs from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import { atomicWrite } from "../../lib/atomic.mjs";

export const VIDEO_EXTENSIONS = new Set([".mp4", ".webm"]);
export const WEB_EXTENSIONS = new Set([".html", ".htm"]);
export const PREVIEW_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);

export function isPathWithin(candidate, root) {
  const rel = path.win32.relative(path.win32.resolve(root), path.win32.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.win32.isAbsolute(rel));
}

export function isSafeRelativePath(relativePath) {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\0")) return false;
  const normalized = relativePath.replaceAll("/", "\\");
  if (path.win32.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) return false;
  return !normalized.split("\\").some((part) => part === "" || part === "." || part === "..");
}

export function resolveWallpaperFilePath(directory, relativePath) {
  if (!isSafeRelativePath(relativePath)) return null;
  const candidate = path.win32.resolve(directory, relativePath);
  return isPathWithin(candidate, directory) ? candidate : null;
}

export function parseProjectJson(content) {
  let raw;
  try {
    raw = JSON.parse(String(content).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const type = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  if (!type || type === "preset") return null;
  return {
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : null,
    type,
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file.trim() : null,
    preview: typeof raw.preview === "string" && raw.preview.trim() ? raw.preview.trim() : null
  };
}

export function classifyWallpaperType(type) {
  const value = String(type || "").trim().toLowerCase();
  if (value === "video" || value === "web") return value;
  if (value === "scene") return "scene";
  return "other";
}

export function isWallpaperEntryFile(kind, relativePath) {
  if (!isSafeRelativePath(relativePath)) return false;
  const ext = path.win32.extname(relativePath).toLowerCase();
  if (kind === "video") return VIDEO_EXTENSIONS.has(ext);
  if (kind === "web") return WEB_EXTENSIONS.has(ext);
  return false;
}

export function isPreviewFile(relativePath) {
  return isSafeRelativePath(relativePath) && PREVIEW_EXTENSIONS.has(path.win32.extname(relativePath).toLowerCase());
}

export function projectIdFor(source, folderName) {
  return `${source}:${folderName}`;
}

function displayWallpaperRoot(autoRoots, roots) {
  for (const root of roots) {
    if (/wallpaper_engine$/i.test(root.directory) || /\\projects\\(myprojects|defaultprojects)$/i.test(root.directory)) {
      const parts = root.directory.split(/[\\/]/);
      const idx = parts.findIndex((p) => p.toLowerCase() === "wallpaper_engine");
      if (idx > 0) return parts.slice(0, idx + 1).join("\\");
    }
  }
  if (autoRoots.length) {
    const first = autoRoots[0];
    const parts = first.split(/[\\/]/);
    const idx = parts.findIndex((p) => p.toLowerCase() === "steam");
    if (idx >= 0 && parts[idx + 1] && !/^steamapps$/i.test(parts[idx + 1])) {
      // Steam 根目录（如 D:\steam）下展示其 Wallpaper Engine 常见路径
      return parts.slice(0, idx + 1).join("\\") + "\\steamapps\\common\\wallpaper_engine";
    }
    if (parts[parts.length - 1] && /steamapps|workshop|431960/i.test(parts[parts.length - 1])) {
      return parts.slice(0, Math.max(1, parts.findIndex((p) => p.toLowerCase() === "steamapps"))).join("\\") + "\\steamapps\\common\\wallpaper_engine";
    }
    return first;
  }
  return roots.length ? roots[0].directory : "";
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function isFile(target) {
  try { return fs.statSync(target).isFile(); } catch { return false; }
}

export function parseSteamLibraryFolders(text) {
  const roots = [];
  const re = /"path"\s+"([^"]+)"/g;
  let match;
  while ((match = re.exec(String(text || "")))) {
    roots.push(match[1].replaceAll("\\\\", "\\"));
  }
  return roots;
}

export async function detectSteamLibraryRoots(options = {}) {
  const env = options.env || process.env;
  const candidates = [];
  if (options.steamPath) candidates.push(options.steamPath);
  else if (env.STEAM_PATH) candidates.push(env.STEAM_PATH);
  else {
    const regExe = path.join(env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    const regText = await new Promise((resolve) => {
      execFile(regExe, ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
        resolve(error ? "" : String(stdout || ""));
      });
    });
    const regMatch = regText.match(/SteamPath\s+REG_SZ\s+([^\r\n]+)/i);
    if (regMatch) candidates.push(regMatch[1].trim());
    candidates.push("C:\\Program Files (x86)\\Steam", "D:\\steam", "E:\\steam", "F:\\steam");
  }

  const libraries = new Set();
  for (const candidate of candidates) {
    if (!candidate || !isDirectory(candidate)) continue;
    addLibraryUnique(libraries, path.win32.resolve(candidate));
    try {
      const vdf = fs.readFileSync(path.join(candidate, "steamapps", "libraryfolders.vdf"), "utf8");
      for (const lib of parseSteamLibraryFolders(vdf)) {
        if (isDirectory(lib)) addLibraryUnique(libraries, path.win32.resolve(lib));
      }
    } catch { /* 没有 libraryfolders.vdf 时只保留安装根目录 */ }
  }
  return [...libraries];
}

function addLibraryUnique(set, dir) {
  const resolved = path.win32.resolve(dir);
  for (const existing of set) {
    if (existing.toLowerCase() === resolved.toLowerCase()) return;
  }
  set.add(resolved);
}

export function expandSelectedDirectory(selectedDirectory, sourceHint = "custom") {
  if (!selectedDirectory || !String(selectedDirectory).trim()) return [];
  const selected = path.win32.resolve(String(selectedDirectory).trim());
  if (isFile(path.join(selected, "project.json"))) {
    return [{ directory: path.win32.dirname(selected), source: "custom" }];
  }
  const base = path.win32.basename(selected).toLowerCase();
  if (base === "myprojects") return [{ directory: selected, source: "my" }];
  if (base === "defaultprojects") return [{ directory: selected, source: "default" }];
  if (base === "431960") return [{ directory: selected, source: "workshop" }];
  // Steam 库根目录（含 steamapps 子目录）与 steamapps 目录本身都要展开三类项目源。
  if (base === "steamapps" || isDirectory(path.join(selected, "steamapps"))) {
    const baseApps = base === "steamapps" ? selected : path.join(selected, "steamapps");
    const subs = [
      { directory: path.join(baseApps, "common", "wallpaper_engine", "projects", "myprojects"), source: "my" },
      { directory: path.join(baseApps, "common", "wallpaper_engine", "projects", "defaultprojects"), source: "default" },
      { directory: path.join(baseApps, "workshop", "content", "431960"), source: "workshop" }
    ].filter((entry) => isDirectory(entry.directory));
    return subs.length ? subs : [{ directory: selected, source: "custom" }];
  }
  const installSubs = [
    { directory: path.join(selected, "projects", "myprojects"), source: "my" },
    { directory: path.join(selected, "projects", "defaultprojects"), source: "default" }
  ].filter((entry) => isDirectory(entry.directory));
  if (installSubs.length) {
    const workshop = path.resolve(selected, "..", "..", "workshop", "content", "431960");
    if (isDirectory(workshop)) installSubs.push({ directory: workshop, source: "workshop" });
    return installSubs;
  }
  const workshopUnderSteamapps = path.join(selected, "steamapps", "workshop", "content", "431960");
  if (isDirectory(workshopUnderSteamapps)) {
    return [{ directory: workshopUnderSteamapps, source: "workshop" }];
  }
  return [{ directory: selected, source: sourceHint }];
}

async function scanSourceDirectory(baseDirectory, source, stats) {
  let entries = [];
  try {
    entries = await fs.promises.readdir(baseDirectory, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(baseDirectory, entry.name);
    let parsed = null;
    try {
      parsed = parseProjectJson(await fs.promises.readFile(path.join(directory, "project.json"), "utf8"));
    } catch {
      continue;
    }
    if (!parsed) continue;
    const type = classifyWallpaperType(parsed.type);
    if (type !== "video" && type !== "web") {
      stats.excludedCount += 1;
      continue;
    }
    let entryRelativePath = null;
    if (parsed.file && isWallpaperEntryFile(type, parsed.file)) {
      const abs = resolveWallpaperFilePath(directory, parsed.file);
      if (abs && isFile(abs)) entryRelativePath = parsed.file.replaceAll("\\", "/");
    }
    if (!entryRelativePath) {
      stats.excludedCount += 1;
      continue;
    }
    let previewRelativePath = null;
    if (parsed.preview && isPreviewFile(parsed.preview)) {
      const abs = resolveWallpaperFilePath(directory, parsed.preview);
      if (abs && isFile(abs)) previewRelativePath = parsed.preview.replaceAll("\\", "/");
    }
    out.push({
      id: projectIdFor(source, entry.name),
      title: parsed.title || entry.name,
      type,
      source,
      directory,
      entryRelativePath,
      previewRelativePath
    });
  }
  return out;
}

export function createWallpaperCatalog(options = {}) {
  const configDir = options.configDir || path.join(osHome(), ".config", "magpie");
  const settingsFile = options.settingsFile || path.join(configDir, "codex-toolbox-dynamic-wallpaper.json");
  const env = options.env || process.env;
  let cached = null;
  let inflight = null;

  function readCustomDir() {
    try {
      const value = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      return typeof value.customDir === "string" && value.customDir.trim() ? value.customDir.trim() : null;
    } catch {
      return null;
    }
  }

  async function scan() {
    const customDir = readCustomDir();
    const autoRoots = customDir ? [] : await detectSteamLibraryRoots({ env });
    const selectedInputs = customDir ? [customDir] : autoRoots;
    const roots = [];
    const seenDirs = new Set();
    for (const input of selectedInputs) {
      for (const root of expandSelectedDirectory(input)) {
        const key = root.directory.toLowerCase();
        if (!seenDirs.has(key)) {
          seenDirs.add(key);
          roots.push(root);
        }
      }
    }
    const stats = { excludedCount: 0 };
    const groups = await Promise.all(roots.map((r) => scanSourceDirectory(r.directory, r.source, stats)));
    const byId = new Map();
    for (const list of groups) {
      for (const item of list) {
        if (!byId.has(item.id)) byId.set(item.id, item);
      }
    }
    const projects = [...byId.values()].sort((left, right) =>
      left.title.localeCompare(right.title, "zh-Hans-CN", { numeric: true, sensitivity: "base" }) || left.id.localeCompare(right.id)
    );
    const snapshot = {
      customDir,
      directory: customDir || displayWallpaperRoot(autoRoots, roots),
      autoDetected: !customDir,
      roots: roots.map((r) => r.directory),
      items: projects.map((p) => ({
        id: p.id,
        title: p.title,
        type: p.type,
        previewUrl: p.previewRelativePath
          ? `https://we-wallpaper.local/preview/${encodeURIComponent(p.id)}`
          : null
      })),
      excludedCount: stats.excludedCount
    };
    cached = { snapshot, projects };
    return cached;
  }

  return {
    async list({ refresh = false } = {}) {
      if (!refresh && cached) return cached.snapshot;
      if (inflight) {
        await inflight;
        if (!refresh && cached) return cached.snapshot;
      }
      inflight = scan().finally(() => { inflight = null; });
      return (await inflight).snapshot;
    },
    async getProject(id) {
      if (!cached) await this.list();
      let found = cached.projects.find((p) => p.id === id);
      if (!found && id) {
        await this.list({ refresh: true });
        found = cached.projects.find((p) => p.id === id);
      }
      return found || null;
    },
    getCustomDir: readCustomDir,
    setCustomDir(customDir) {
      const value = customDir && String(customDir).trim() ? String(customDir).trim() : null;
      atomicWrite(settingsFile, JSON.stringify({ customDir: value }, null, 2) + "\n");
      cached = null;
      return value;
    }
  };
}

function osHome() {
  return process.env.USERPROFILE || process.env.HOME || "";
}
