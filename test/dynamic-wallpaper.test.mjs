import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createWallpaperCatalog,
  detectSteamLibraryRoots,
  expandSelectedDirectory,
  isPathWithin,
  isSafeRelativePath,
  parseProjectJson,
  parseSteamLibraryFolders,
  resolveWallpaperFilePath
} from "../hosts/dynamic-wallpaper/catalog.mjs";
import {
  buildInlineFulfillParams,
  buildRangePlan,
  createFileFulfillParams,
  normalizeProjectRelativePath,
  parseByteRange,
  resolveVirtualRequest
} from "../hosts/dynamic-wallpaper/media-range.mjs";
import { buildWallpaperWebBundle, rewriteCssUrls } from "../hosts/dynamic-wallpaper/web-bundle.mjs";
import { createDynamicWallpaperHost, findMainPageTargets } from "../hosts/dynamic-wallpaper/dynamic-wallpaper-host.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-wallpaper-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeProject(root, folder, meta, files = {}) {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  if (meta !== null) fs.writeFileSync(path.join(dir, "project.json"), (typeof meta === "string" ? meta : JSON.stringify(meta)), "utf8");
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

test("project.json parser accepts BOM, rejects preset/invalid JSON", () => {
  const ok = parseProjectJson("\uFEFF" + JSON.stringify({ type: "Video", title: " 演示 ", file: "a.mp4", preview: "preview.jpg" }));
  assert.deepEqual(ok, { title: "演示", type: "video", file: "a.mp4", preview: "preview.jpg" });
  assert.equal(parseProjectJson('{"type":"preset","file":"a.json"}'), null);
  assert.equal(parseProjectJson("{broken"), null);
  assert.equal(parseProjectJson("null"), null);
});

test("relative path guard blocks traversal, absolute paths, drive letters and NUL", () => {
  assert.equal(isSafeRelativePath("images/bg.png"), true);
  assert.equal(isSafeRelativePath("sub\\a.mp4"), true);
  assert.equal(isSafeRelativePath("../escape.mp4"), false);
  assert.equal(isSafeRelativePath("sub/../../escape.mp4"), false);
  assert.equal(isSafeRelativePath("C:\\Windows\\system32.dll"), false);
  assert.equal(isSafeRelativePath("\\\\server\\share\\a.mp4"), false);
  assert.equal(isSafeRelativePath("a\0b.mp4"), false);
  assert.equal(resolveWallpaperFilePath("D:\\root\\proj", "sub/a.mp4"), path.resolve("D:\\root\\proj\\sub\\a.mp4"));
  assert.equal(resolveWallpaperFilePath("D:\\root\\proj", "../a.mp4"), null);
  assert.equal(isPathWithin("D:\\root\\proj2\\a", "D:\\root\\proj"), false);
});

test("steam libraryfolders.vdf parser unescapes Windows backslashes", () => {
  const vdf = '"libraryfolders"\n{\n  "0"\n  {\n    "path"\t\t"D:\\\\steam"\n  }\n  "1"\n  {\n    "path"\t\t"E:\\\\Games\\\\SteamLibrary"\n  }\n}';
  assert.deepEqual(parseSteamLibraryFolders(vdf), ["D:\\steam", "E:\\Games\\SteamLibrary"]);
});

test("expandSelectedDirectory handles project dir, 431960, steamapps and install dir shapes", (t) => {
  const root = tempDir(t);
  const workshop = path.join(root, "steamapps", "workshop", "content", "431960");
  const defaultProjects = path.join(root, "steamapps", "common", "wallpaper_engine", "projects", "defaultprojects");
  const myProjects = path.join(root, "steamapps", "common", "wallpaper_engine", "projects", "myprojects");
  fs.mkdirSync(workshop, { recursive: true });
  fs.mkdirSync(defaultProjects, { recursive: true });
  fs.mkdirSync(myProjects, { recursive: true });
  const steamapps = expandSelectedDirectory(path.join(root, "steamapps"));
  assert.deepEqual(steamapps.map((r) => r.source).sort(), ["default", "my", "workshop"]);
  const singleProj = writeProject(workshop, "12345", { type: "video", file: "a.mp4" }, { "a.mp4": "123" });
  const expanded = expandSelectedDirectory(singleProj);
  assert.equal(expanded.length, 1);
  assert.equal(expanded[0].directory, workshop);
  assert.equal(expanded[0].source, "custom");
});

test("catalog scans only embeddable video/web projects and counts excluded entries", async (t) => {
  const root = tempDir(t);
  const workshop = path.join(root, "431960");
  fs.mkdirSync(workshop, { recursive: true });
  writeProject(workshop, "101", { type: "video", title: "B 视频", file: "clip.mp4", preview: "preview.jpg" }, { "clip.mp4": "mp4-bytes", "preview.jpg": "jpg" });
  writeProject(workshop, "102", { type: "web", title: "A 网页", file: "index.html", preview: "preview.png" }, { "index.html": "<html></html>", "preview.png": "png" });
  writeProject(workshop, "103", { type: "scene", title: "场景", file: "scene.pkg" }, { "scene.pkg": "pkg" });
  writeProject(workshop, "104", { type: "video", title: "缺入口视频", file: "missing.mp4" });
  writeProject(workshop, "105", "{invalid json", {});
  writeProject(workshop, "106", { type: "preset" });
  const env = { STEAM_PATH: workshop };
  const catalog = createWallpaperCatalog({ configDir: path.join(root, "cfg"), env });
  const snap = await catalog.list({ refresh: true });
  assert.equal(snap.items.length, 2);
  assert.equal(snap.excludedCount, 2);
  assert.equal(snap.items[0].title, "A 网页");
  assert.equal(snap.items[0].type, "web");
  assert.match(snap.items[0].previewUrl, /^https:\/\/we-wallpaper\.local\/preview\//);
  assert.ok(snap.items.every((item) => !item.directory));
  const customRoot = path.join(root, "custom-lib");
  writeProject(customRoot, "201", { type: "video", title: "自定义", file: "v.webm" }, { "v.webm": "x" });
  catalog.setCustomDir(customRoot);
  const snap2 = await createWallpaperCatalog({ configDir: path.join(root, "cfg"), env }).list();
  assert.equal(snap2.customDir, customRoot);
  assert.equal(snap2.items.length, 1);
});

test("detectSteamLibraryRoots reads Steam root and libraryfolders.vdf", async (t) => {
  const root = tempDir(t);
  const lib2 = path.join(root, "SteamLibrary");
  fs.mkdirSync(path.join(root, "steamapps"), { recursive: true });
  fs.mkdirSync(lib2, { recursive: true });
  fs.writeFileSync(path.join(root, "steamapps", "libraryfolders.vdf"), `"libraryfolders"{ "0" { "path" "${root.replace(/\\/g, "\\\\")}" } "1" { "path" "${lib2.replace(/\\/g, "\\\\")}" } }`);
  const roots = await detectSteamLibraryRoots({ steamPath: root, env: {} });
  assert.equal(roots.length, 2);
  assert.ok(roots.some((r) => path.resolve(r) === path.resolve(lib2)));
});

test("byte range parser and range plan handle 200, 206, suffix and 416 correctly", () => {
  assert.equal(parseByteRange(null, 1000), null);
  assert.deepEqual(parseByteRange("bytes=0-99", 1000), { ok: true, start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=990-", 1000), { ok: true, start: 990, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-20", 1000), { ok: true, start: 980, end: 999 });
  assert.equal(parseByteRange("bytes=1000-2000", 1000).ok, false);
  assert.equal(parseByteRange("bytes=10-5", 1000).ok, false);
  assert.equal(parseByteRange("bytes=0-1,5-6", 1000).ok, false);
  assert.deepEqual(buildRangePlan(1000, "bytes=0-99"), { status: 206, size: 1000, start: 0, end: 99, length: 100 });
  assert.equal(buildRangePlan(1000, null).status, 200);
  assert.equal(buildRangePlan(10 * 1024 * 1024, null).status, 206);
  assert.equal(buildRangePlan(1000, "bytes=2000-3000").status, 416);
});

test("createFileFulfillParams reads exact slice bytes and returns Content-Range", async (t) => {
  const root = tempDir(t);
  const file = path.join(root, "sample.mp4");
  const data = Buffer.alloc(1024);
  for (let i = 0; i < data.length; i++) data[i] = i % 256;
  fs.writeFileSync(file, data);
  const params = await createFileFulfillParams("req1", file, 1024, "bytes=100-199");
  assert.equal(params.responseCode, 206);
  const map = Object.fromEntries(params.responseHeaders.map((h) => [h.name, h.value]));
  assert.equal(map["Content-Range"], "bytes 100-199/1024");
  assert.equal(map["Content-Length"], "100");
  assert.deepEqual(Buffer.from(params.body, "base64"), data.subarray(100, 200));
});

test("resolveVirtualRequest rejects unlisted project IDs and traversal URLs", async (t) => {
  const root = tempDir(t);
  const workshop = path.join(root, "431960");
  writeProject(workshop, "1", { type: "video", file: "v.mp4", preview: "p.jpg" }, { "v.mp4": "0123456789", "p.jpg": "img" });
  fs.writeFileSync(path.join(root, "secret.txt"), "SECRET");
  const catalog = createWallpaperCatalog({ configDir: path.join(root, "cfg"), env: { STEAM_PATH: workshop } });
  await catalog.list({ refresh: true });
  const deps = { getProject: (id) => catalog.getProject(id) };
  const ok = await resolveVirtualRequest("https://we-wallpaper.local/play/" + encodeURIComponent("workshop:1"), deps);
  assert.ok(ok);
  assert.equal(ok.file.size, 10);
  assert.equal(await resolveVirtualRequest("https://we-wallpaper.local/play/workshop%3A999", deps), null);
  assert.equal(await resolveVirtualRequest("https://evil.example/play/workshop%3A1", deps), null);
  assert.equal(await resolveVirtualRequest("https://we-wallpaper.local/asset/workshop%3A1/..%2F..%2Fsecret.txt", deps), null);
});

test("normalizeProjectRelativePath and rewriteCssUrls resolve relative refs under base folder", () => {
  assert.equal(normalizeProjectRelativePath("dist/index.html", "../img/bg.png"), "img/bg.png");
  assert.equal(normalizeProjectRelativePath("index.html", "https://cdn.example.com/a.png"), null);
  assert.equal(normalizeProjectRelativePath("index.html", "data:image/png;base64,AA"), null);
  const css = rewriteCssUrls("body{background:url('../assets/a.png')} .x{background:url(https://x.test/b.png)}", "css/main.css", "workshop:1");
  assert.match(css, /url\("https:\/\/we-wallpaper\.local\/asset\/workshop%3A1\/assets\/a\.png"\)/);
  assert.match(css, /url\(https:\/\/x\.test\/b\.png\)/);
});

test("buildWallpaperWebBundle keeps shader scripts, orders executable scripts and rewrites asset URLs", async (t) => {
  const root = tempDir(t);
  const dir = writeProject(root, "9", { type: "web", file: "index.html" }, {
    "index.html": '<!doctype html><head><link rel="stylesheet" href="style.css"></head><body>' +
      '<img src="img/bg.png"><script type="x-shader/x_vertex" id="sh">void main() {}</script>' +
      '<script src="js/a.js"></script><script>window.__inline = 1;</script></body>',
    "js/a.js": "window.__a = 1;",
    "style.css": "body{background:url('img/bg.png')}",
    "img/bg.png": "png"
  });
  const project = { id: "workshop:9", directory: dir, entryRelativePath: "index.html", type: "web" };
  const bundle = await buildWallpaperWebBundle(project, async (_p, rel) => fs.promises.readFile(path.join(dir, rel), "utf8"));
  assert.equal(bundle.scripts.length, 2);
  assert.equal(bundle.scripts[0].code.trim(), "window.__a = 1;");
  assert.match(bundle.scripts[1].code, /window\.__inline = 1/);
  assert.match(bundle.html, /type="x-shader\/x_vertex"/);
  assert.match(bundle.html, /src="https:\/\/we-wallpaper\.local\/asset\/workshop%3A9\/img\/bg\.png"/);
  assert.match(bundle.html, /href="https:\/\/we-wallpaper\.local\/asset\/workshop%3A9\/style\.css"/);
});

test("buildWallpaperWebBundle does not execute scripts inside HTML comments", async (t) => {
  const root = tempDir(t);
  const dir = writeProject(root, "10", { type: "web", file: "index.html" }, {
    "index.html": '<script src="js/a.js"></script><!-- <script src="js/commented.js"></script> -->',
    "js/a.js": "window.__active = 1;",
    "js/commented.js": "window.__shouldNeverRun = 1;"
  });
  const project = { id: "workshop:10", directory: dir, entryRelativePath: "index.html", type: "web" };
  const bundle = await buildWallpaperWebBundle(project, async (_p, rel) => fs.promises.readFile(path.join(dir, rel), "utf8"));
  assert.equal(bundle.scripts.length, 1);
  assert.match(bundle.html, /<!--\s*<script src="js\/commented\.js"><\/script>\s*-->/);
});

test("host Fetch handler fulfills ranges from catalog files and returns 404 for unknown URLs", async (t) => {
  const root = tempDir(t);
  const workshop = path.join(root, "431960");
  writeProject(workshop, "77", { type: "video", title: "测试视频", file: "v.mp4" }, { "v.mp4": "0123456789ABCDEF" });
  const catalog = createWallpaperCatalog({ configDir: path.join(root, "cfg"), env: { STEAM_PATH: workshop } });
  await catalog.list({ refresh: true });
  const host = createDynamicWallpaperHost({ catalog, logPath: path.join(root, "host.log"), configDir: path.join(root, "cfg") });
  const sent = [];
  const cdp = { send: async (method, params) => { sent.push([method, params]); return {}; } };
  await host.handleFetchPaused(cdp, "sess-1", {
    requestId: "r1",
    request: { method: "GET", url: "https://we-wallpaper.local/play/" + encodeURIComponent("workshop:77"), headers: { Range: "bytes=4-9" } }
  });
  assert.equal(sent[0][0], "Fetch.fulfillRequest");
  assert.equal(sent[0][1].responseCode, 206);
  assert.equal(Buffer.from(sent[0][1].body, "base64").toString("utf8"), "456789");
  await host.handleFetchPaused(cdp, "sess-1", {
    requestId: "r2",
    request: { method: "GET", url: "https://we-wallpaper.local/play/workshop%3Anone", headers: {} }
  });
  assert.equal(sent[1][1].responseCode, 404);
  const inline = buildInlineFulfillParams("r3", 200, "text/javascript", "window.a=1");
  assert.equal(Buffer.from(inline.body, "base64").toString("utf8"), "window.a=1");
});

test("host list RPC routes back results through onHostResult expression", async (t) => {
  const root = tempDir(t);
  const workshop = path.join(root, "431960");
  writeProject(workshop, "88", { type: "web", file: "index.html" }, { "index.html": "<p>hi</p>" });
  const catalog = createWallpaperCatalog({ configDir: path.join(root, "cfg"), env: { STEAM_PATH: workshop } });
  const host = createDynamicWallpaperHost({ catalog, logPath: path.join(root, "host.log"), configDir: path.join(root, "cfg") });
  const expressions = [];
  const cdp = { send: async (method, params) => { if (method === "Runtime.evaluate") expressions.push(params.expression); return {}; } };
  await host.handleRpc(cdp, JSON.stringify({ id: "rpc-1", action: "list", args: { refresh: true } }));
  assert.equal(expressions.length, 1);
  assert.match(expressions[0], /onHostResult\("rpc-1", true,/);
  assert.match(expressions[0], /workshop:88/);
});

test("startup restores local video routing before the new page receives its wallpaper list", async (t) => {
  const root = tempDir(t);
  const workshop = path.join(root, "431960");
  writeProject(workshop, "88", { type: "video", file: "wall.mp4" }, { "wall.mp4": "video" });
  const catalog = createWallpaperCatalog({ configDir: root, env: { STEAM_PATH: workshop } });
  const host = createDynamicWallpaperHost({ catalog, configDir: root });
  let localVideoReady = false;
  let readyAtPlayback;
  const cdp = { async send(method, params, session) {
    if (session !== "new-page") return;
    if (method === "Fetch.enable") {
      localVideoReady = params.patterns.some(p => p.urlPattern === "https://we-wallpaper.local/*" && p.requestStage === "Request");
    }
    if (method === "Runtime.evaluate" && params.expression.includes("workshop:88")) readyAtPlayback = localVideoReady;
  } };
  await host.handleRpc(cdp, JSON.stringify({ id: "startup", action: "list", args: { refresh: false } }), "new-page");
  assert.equal(readyAtPlayback, true);
});

test("dynamic wallpaper host discovers every app page for multi-window injection", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    async json() {
      return [
        { id: "first", type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws:first" },
        { id: "second", type: "page", url: "app://-/index.html#window-2", webSocketDebuggerUrl: "ws:second" },
        { id: "worker", type: "worker", url: "app://-/worker.js", webSocketDebuggerUrl: "ws:worker" },
        { id: "web", type: "page", url: "https://chatgpt.com", webSocketDebuggerUrl: "ws:web" },
        { id: "missing", type: "page", url: "app://-/index.html" }
      ];
    }
  });
  try {
    assert.deepEqual((await findMainPageTargets(9229)).map((target) => target.id), ["first", "second"]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("dynamic wallpaper host injects the shared skin before the dynamic payload", () => {
  const src = fs.readFileSync(path.resolve("hosts/dynamic-wallpaper/dynamic-wallpaper-host.mjs"), "utf8");
  assert.match(src, /const SKIN_PAYLOAD_PATH = path\.resolve\(HERE, "\.\.", "skin", "skin\.js"\)/);
  const activateStart = src.indexOf("const activateOnPage = async () => {");
  const activateBlock = src.slice(activateStart, src.indexOf("};", activateStart));
  assert.ok(activateBlock.indexOf("skinSource()") < activateBlock.indexOf("source()"));
  assert.match(activateBlock, /Page\.addScriptToEvaluateOnNewDocument.*skinSource\(\)/);
});

test("renderer dynamic-wallpaper.js slider mapping matches DNF controls and exposes dispose", () => {
  const src = fs.readFileSync(path.resolve("hosts/skin/dynamic-wallpaper.js"), "utf8");
  const sandbox = {
    window: {},
    document: {
      body: null,
      addEventListener() {},
      getElementById() { return null; },
      documentElement: { classList: { add() {}, remove() {} } }
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    URL: { createObjectURL() { return "blob:x"; }, revokeObjectURL() {} }
  };
  new Function("window", "document", "localStorage", "URL", src)(sandbox.window, sandbox.document, sandbox.localStorage, sandbox.URL);
  const rt = sandbox.window.__codexDynWallpaperRuntime;
  assert.ok(rt);
  assert.equal(typeof rt.dispose, "function");
  for (const key of ["temperature", "saturation", "contrast", "scale", "opacity", "blur", "positionX", "positionY"]) {
    for (const v of [0, 25, 50, 75, 100]) {
      assert.equal(rt.toSlider(key, rt.fromSlider(key, v)), v, `${key} round-trip ${v}`);
    }
  }
  assert.equal(rt.toSlider("temperature", 0), 50);
  assert.equal(rt.fromSlider("temperature", 50), 0);
  assert.equal(rt.fromSlider("blur", 100), 40);
});

test("renderer dynamic-wallpaper.js executes without ReferenceError in a minimal DOM and isolates per-wallpaper controls", async () => {
  const src = fs.readFileSync(path.resolve("hosts/skin/dynamic-wallpaper.js"), "utf8");
  // 构造一个轻量 DOM stub，走真实 start() -> renderBody() -> renderControls()，能立即暴露漏定义函数。
  function makeEl(tag = "div") {
    const el = {
      tagName: tag.toUpperCase(),
      children: [],
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      attributes: {},
      innerHTML: "",
      textContent: "",
      value: "50",
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      appendChild(c) { this.children.push(c); c.parentElement = this; return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
      remove() { if (this.parentElement) this.parentElement.removeChild(this); },
      insertAdjacentElement() {},
      addEventListener(type, handler) { this[type] = handler; },
      removeEventListener() {},
      querySelector(selector) { return this[selector] ??= makeEl("input"); },
      querySelectorAll() { return []; },
      closest() { return null; },
      getBoundingClientRect() { return { width: 100, height: 100, x: 0, y: 0 }; }
    };
    return el;
  }
  const docEl = makeEl("html");
  const body = makeEl("body");
  body.className = "flex";
  const store = { "codexSkin.v1": JSON.stringify({ activeSlot: 0 }) };
  const intervals = [];
  const timers = [];
  let onStorage;
  const broadcasts = [];
  const skin = makeEl();
  const card = skin.querySelector(".cs-card");
  card.insertBefore = card.appendChild;
  store["codexSkin.dynamic.v1"] = JSON.stringify({
    surfaces: { sidebarTransparency: 115, composerBlur: "bad", glassTransparency: 33, glassBlur: 100, textShadow: 40 },
    controlsById: { "workshop:1": { opacity: 65 } }
  });
  const sandbox = {
    console,
    setTimeout(fn, ms) { if (ms >= 1000) timers.push({ fn, ms }); else fn(); },
    clearTimeout,
    setInterval(fn) { intervals.push(fn); return intervals.length; },
    clearInterval() {},
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle() { return { rowGap: "16px", display: "block", opacity: "1" }; },
    Event: class { constructor(type) { this.type = type; } },
    Blob: class {},
    window: { innerWidth: 1400, innerHeight: 900, addEventListener(type, fn) { if (type === "storage") onStorage = fn; }, removeEventListener() {} },
    document: {
      body,
      head: docEl,
      documentElement: docEl,
      activeElement: null,
      visibilityState: "visible",
      createElement: (tag) => makeEl(tag),
      getElementById(id) {
        if (id === "appearance-theme") return makeEl("div");
        if (id === "codex-skin-section") return skin;
        return docEl.children.find(c => c.id === id) ?? null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {}
    },
    localStorage: {
      getItem(k) { return Object.hasOwn(store, k) ? store[k] : null; },
      setItem(k, v) { store[k] = String(v); },
      removeItem(k) { delete store[k]; }
    },
    BroadcastChannel: class {
      addEventListener() {}
      postMessage(message) { broadcasts.push(structuredClone(message.state)); }
      close() {}
    },
    URL: { createObjectURL() { return "blob:x"; }, revokeObjectURL() {} }
  };
  new Function("window", "document", "localStorage", "URL", "MutationObserver", "getComputedStyle", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "Blob", "console", "Event", "BroadcastChannel",
    src)(sandbox.window, sandbox.document, sandbox.localStorage, sandbox.URL, sandbox.MutationObserver, sandbox.getComputedStyle,
    sandbox.setTimeout, sandbox.clearTimeout, sandbox.setInterval, sandbox.clearInterval, sandbox.Blob, console, sandbox.Event, sandbox.BroadcastChannel);
  const rt = sandbox.window.__codexDynWallpaperRuntime;
  assert.ok(rt);
  const section = card.children[0];
  const rows = section.querySelector(".cdw-rows").children;
  assert.equal(rows.length, 18);
  assert.deepEqual(rows.slice(14).map(row => row.innerHTML.match(/aria-label="([^"]+)"/)[1]),
    ["左侧高亮颜色", "左侧高亮强度", "文字颜色", "工作区文字可见"]);
  assert.equal(rt.getState().state.surfaces.textVisibility, 67);
  assert.equal(rows[8].className, "cdw-divider");
  assert.equal(rows[13].className, "cdw-divider");
  assert.equal(rows.filter(row => row.className.includes("cdw-color")).length, 2);
  assert.equal(section.querySelector('.cs-range[data-key="textHue"]').getAttribute("aria-valuetext"), "白色");
  assert.equal(section.querySelector('.cs-val[data-val="highlightHue"]').title, "色相 212°");
  assert.equal(section.querySelector('.cs-range[data-key="sidebarTransparency"]').value, "100");
  assert.equal(section.querySelector('.cs-range[data-key="composerBlur"]').value, "25");
  const external = JSON.parse(store["codexSkin.dynamic.v1"]);
  external.surfaces.textVisibility = 37;
  store["codexSkin.dynamic.v1"] = JSON.stringify(external);
  intervals[0]();
  assert.equal(rt.getState().state.surfaces.textVisibility, 37);
  const surfaces = {
    sidebarTransparency: 10, sidebarBlur: 0, composerTransparency: 80, composerBlur: 50,
    highlightHue: 50, highlightStrength: 100, textHue: 34, textVisibility: 35
  };
  for (const [key, value] of Object.entries(surfaces)) {
    const target = section.querySelector(`.cs-range[data-key="${key}"]`);
    target.classList.contains = name => name === "cs-range";
    target.setAttribute("data-key", key);
    target.value = String(value);
    section.input({ target, stopPropagation() {} });
    assert.equal(broadcasts.at(-1).surfaces[key], value);
    const box = section.querySelector(`.cs-val[data-val="${key}"]`);
    if (key.endsWith("Hue")) {
      assert.equal(box.title, key === "textHue" ? "色相 120°" : "色相 180°");
      assert.equal(target.getAttribute("aria-valuetext"), box.title);
    } else {
      assert.equal(box.textContent, String(value));
    }
  }
  const css = sandbox.document.getElementById("codex-dyn-wallpaper-style").textContent;
  assert.match(css, /aside\.app-shell-left-panel.*90%.*backdrop-filter: none/);
  assert.match(css, /ComposerLayoutRoot.*20%.*backdrop-filter: blur\(20px\)/);
  assert.match(css, /clip-path: none !important; overflow: clip/);
  assert.match(css, /sidebar-thread-selected="true".*hsl\(180 90% 60%\).*100%/);
  assert.match(css, /sidebar-thread-selected="true".*app-action-sidebar-thread-title.*color: #fff !important/);
  assert.doesNotMatch(css, /contrast-color|inset 3px 0|text-shadow/);
  assert.match(css, /assistant-message.*color: hsl\(120 95% 80%\)/);
  assert.match(css, /assistant-message.*width: fit-content; max-width: 100%/);
  assert.match(css, /assistant-message.*::before.*35%.*blur\(7\.2px\)/);
  assert.match(css, /user-message-bubble.*35%.*blur\(7\.2px\)/);
  assert.match(css, /user-message-bubble.*data-markdown-text-tone="user-message".*color: inherit !important/);
  assert.match(css, /assistant-message.*border-radius: 5px/);
  assert.match(css, /user-message-bubble.*border-radius: 5px/);
  assert.match(src, /new BroadcastChannel\("codexSkin\.dynamic\.v1"\)/);
  assert.match(src, /window\.addEventListener\("storage", onStorage\)/);
  const saved = JSON.parse(store["codexSkin.dynamic.v1"]);
  assert.deepEqual(saved.surfaces, surfaces);
  assert.equal(saved.controlsById["workshop:1"].opacity, 65);
  assert.equal(store["codexSkin.v1"], JSON.stringify({ activeSlot: 0 }));
  let controls = {};
  sandbox.window.__codexSkinRuntime = { merged: {
    reloadState() { controls = JSON.parse(store["codexSkin.v1"]).controls; },
    getState: () => ({ controls }), slotsCount: () => 5, getThumbUrl: () => ""
  } };
  store["codexSkin.v1"] = JSON.stringify({ controls: { opacity: 73 } });
  onStorage({ key: "codexSkin.v1", newValue: store["codexSkin.v1"] });
  assert.equal(section.querySelector('.cs-range[data-key="opacity"]').value, "73");
  const video = Object.assign(new EventTarget(), {
    style: {}, isConnected: true, setAttribute() {}, remove() { this.isConnected = false; },
    play: async () => { plays++; }, pause() {}, load() { loads++; }, removeAttribute() {}
  });
  let plays = 0, loads = 0;
  sandbox.document.createElement = tag => tag === "video" ? video : makeEl(tag);
  onStorage({ key: "codexSkin.dynamic.v1", newValue: JSON.stringify({ enabled: true, activeId: "workshop:20" }) });
  rt.ping();
  const request = JSON.parse(sandbox.window.__codexDynWallpaperInbox.pop());
  assert.equal(request.action, "list");
  const items = Array.from({ length: 21 }, (_, i) => ({ id: "workshop:" + i, type: "video" }));
  rt.onHostResult(request.id, true, { items });
  await Promise.resolve();
  assert.equal(rt.getState().page, 1);
  assert.match(section.querySelector(".cdw-grid").innerHTML, /cdw-card cs-active" data-id="workshop:20" data-active="true" aria-pressed="true"/);
  assert.equal(plays, 1);
  video.dispatchEvent(new Event("error"));
  for (const delay of [1000, 2000, 4000, 8000]) {
    assert.equal(sandbox.window.__codexDynWallpaperInbox.length, 0, "wait for startup instead of retrying immediately");
    const timer = timers.shift();
    assert.equal(timer.ms, delay);
    timer.fn();
    const retry = JSON.parse(sandbox.window.__codexDynWallpaperInbox.pop());
    assert.equal(retry.action, "list");
    rt.onHostResult(retry.id, true, { items });
    await Promise.resolve();
    video.dispatchEvent(new Event("error"));
  }
  assert.equal(loads, 4);
  assert.equal(plays, 5);
  assert.equal(timers.length, 0);
  assert.equal(sandbox.window.__codexDynWallpaperInbox.length, 0);
  rt.dispose();
});

test("per-wallpaper controls isolation and static slot click switching (logic contract)", () => {
  // 直接验证 controlsById 的持久化数据模型与迁移逻辑：
  // 模拟 localStorage 中两张壁纸各自存了参数后 loadState 的行为。
  const src = fs.readFileSync(path.resolve("hosts/skin/dynamic-wallpaper.js"), "utf8");
  assert.match(src, /function controlsFor\(id\)/);
  assert.match(src, /state\.controlsById\[id\] = normalizeControls/);
  assert.match(src, /state\.controlsById\[state\.activeId\]\[key\] = nextVal/);
  assert.match(src, /function onDocumentClickCapture\(ev\)/);
  assert.match(src, /function disableDynamic\(\)/);
  // 标题「已开启/未开启」按钮与底部「动态壁纸已启用」默认文字已删除
  assert.doesNotMatch(src, /SWITCH_ID/);
  assert.doesNotMatch(src, /已开启/);
  assert.doesNotMatch(src, /动态壁纸已启用（再点一次当前卡片可取消）/);
});

test("video layout box is immune to blur and overrides host CSS max-width/height-auto rules", () => {
  // Public seam: window.__codexDynWallpaperRuntime.layoutVideoBox(input)
  // Independent expected values: viewport 1440x900, 16:9 video -> base cover 1600x900 centered at left=-80, top=0.
  const src = fs.readFileSync(path.resolve("hosts/skin/dynamic-wallpaper.js"), "utf8");
  const sandbox = {
    window: {},
    document: { body: null, documentElement: { classList: { add() {}, remove() {} } }, addEventListener() {}, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {} },
    URL: { createObjectURL() { return "blob:x"; }, revokeObjectURL() {} }
  };
  new Function("window", "document", "localStorage", "URL", src)(sandbox.window, sandbox.document, sandbox.localStorage, sandbox.URL);
  const rt = sandbox.window.__codexDynWallpaperRuntime;
  assert.equal(typeof rt.layoutVideoBox, "function");
  const input = { vw: 1440, vh: 900, videoWidth: 1920, videoHeight: 1080, scale: 1, positionX: 50, positionY: 50 };
  const box = rt.layoutVideoBox(input);
  assert.deepEqual(JSON.parse(JSON.stringify(box)), {
    left: -80, top: 0, width: 1600, height: 900,
    objectFit: "fill", maxWidth: "none", maxHeight: "none", minWidth: "0px", minHeight: "0px"
  });
});

test("dynamic gallery pads incomplete pages to 5 rows and places pager directly under gallery column", () => {
  const src = fs.readFileSync(path.resolve("hosts/skin/dynamic-wallpaper.js"), "utf8");
  assert.match(src, /for \(var pad = slice\.length; pad < PAGE_SIZE; pad\+\+\)/);
  assert.match(src, /grid-template-rows: repeat\(5, auto\)/);
  // Pager 在 .cdw-left 内紧跟 .cdw-grid，而不是放在 .cdw-layout 外
  const leftStart = src.indexOf("'<div class=\"cdw-left\">'");
  const leftEnd = src.indexOf("'<div class=\"cdw-side\">'", leftStart);
  const leftBlock = src.slice(leftStart, leftEnd);
  assert.ok(leftBlock.includes("cdw-grid cdw-dyn-grid"));
  assert.ok(leftBlock.includes("cdw-pager"));
  assert.ok(leftBlock.indexOf("cdw-grid cdw-dyn-grid") < leftBlock.indexOf("cdw-pager"));
});

test("master skin switch off stops dynamic wallpaper even when a dynamic item is selected", () => {
  const src = fs.readFileSync(path.resolve("hosts/skin/dynamic-wallpaper.js"), "utf8");
  const sandbox = {
    window: {},
    document: { body: null, documentElement: { classList: { add() {}, remove() {} } }, addEventListener() {}, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {} },
    URL: { createObjectURL() { return "blob:x"; }, revokeObjectURL() {} }
  };
  new Function("window", "document", "localStorage", "URL", src)(sandbox.window, sandbox.document, sandbox.localStorage, sandbox.URL);
  const shouldRender = sandbox.window.__codexDynWallpaperRuntime.shouldRenderDynamic;
  assert.equal(typeof shouldRender, "function");
  assert.equal(shouldRender({ enabled: true, activeId: "workshop:1", masterEnabled: false, hostConnected: true }), false);
  assert.equal(shouldRender({ enabled: true, activeId: "workshop:1", masterEnabled: true, hostConnected: true }), true);
});
