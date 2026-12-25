/* Codex 动态壁纸 — renderer payload, injected by dynamic-wallpaper-host.mjs over CDP.
   边界约定：
   - 持久化只写 codexSkin.dynamic.v1，绝不改 codexSkin.v1 或 IndexedDB codexSkin。
   - 静态/动态互斥只通过 html.codex-dyn-on 的 CSS 隐藏 #codex-skin-wallpaper，不写静态配置。
   - 脚本执行统一交给宿主走 CDP Runtime.evaluate，本文件不使用 eval / new Function。 */
(function () {
  "use strict";
  var VERSION = "2.1.1";
  var GLOBAL_KEY = "__codexDynWallpaperRuntime";
  var LS_KEY = "codexSkin.dynamic.v1";
  var STYLE_ID = "codex-dyn-wallpaper-style";
  var LAYER_ID = "codex-dyn-wallpaper";
  var SECTION_ID = "codex-dyn-wallpaper-section";
  var ON_CLASS = "codex-dyn-on";
  var PAGE_SIZE = 20;
  var HOST_TIMEOUT_MS = 20000;
  var DEFAULT_CONTROLS = {
    temperature: 0, saturation: 100, contrast: 100,
    scale: 100, opacity: 50, blur: 0, positionX: 50, positionY: 50
  };
  var CONTROLS = [
    { key: "temperature", label: "色温" },
    { key: "saturation", label: "饱和度" },
    { key: "contrast", label: "对比度" },
    { key: "scale", label: "缩放" },
    { key: "opacity", label: "透明度" },
    { key: "blur", label: "模糊度" },
    { key: "positionX", label: "左右移动" },
    { key: "positionY", label: "上下移动" }
  ];

  var previous = window[GLOBAL_KEY];
  if (previous) {
    if (previous.version === VERSION) { previous.ensure(); return; }
    try { if (previous.shutdown) previous.shutdown(); } catch (e) { }
  }

  var state = { enabled: false, activeId: null, controlsById: {}, controls: clone(DEFAULT_CONTROLS), customDir: null };
  var lastStaticActiveSlot = undefined;
  var staticPollTimer = null;
  var catalog = null;
  var catalogLoading = false;
  var catalogError = "";
  var page = 0;
  var observer = null;
  var syncTimer = null;
  var saveTimer = null;
  var watchdogTimer = null;
  var lastHostPing = Date.now();
  var hostConnected = false;
  var mountedType = null;
  var mountedId = null;
  var playerCleanup = null;
  var rpcSeq = 0;
  var pendingRpc = {};
  var disposed = false;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function clamp(n, a, b) { n = Number(n); if (!isFinite(n)) n = a; return Math.min(b, Math.max(a, n)); }
  function round(n) { return Math.round(n); }

  function toSlider(key, v) {
    switch (key) {
      case "temperature": return round((clamp(v, -100, 100) + 100) / 2);
      case "saturation": return round(clamp(v, 0, 200) / 2);
      case "contrast": return round(clamp(v, 0, 200) / 2);
      case "scale": return round(clamp(v, 50, 150) - 50);
      case "blur": return round(clamp(v, 0, 40) / 0.4);
      default: return round(clamp(v, 0, 100));
    }
  }
  function fromSlider(key, s) {
    s = clamp(s, 0, 100);
    switch (key) {
      case "temperature": return s * 2 - 100;
      case "saturation": return s * 2;
      case "contrast": return s * 2;
      case "scale": return s + 50;
      case "blur": return (s * 2) / 5;
      default: return s;
    }
  }

  function normalizeControls(src) {
    var out = clone(DEFAULT_CONTROLS);
    if (!src || typeof src !== "object") return out;
    for (var k in DEFAULT_CONTROLS) {
      if (Object.prototype.hasOwnProperty.call(src, k) && isFinite(Number(src[k]))) out[k] = Number(src[k]);
    }
    return out;
  }

  function controlsFor(id) {
    if (id && Object.prototype.hasOwnProperty.call(state.controlsById, id)) return normalizeControls(state.controlsById[id]);
    return clone(DEFAULT_CONTROLS);
  }

  function syncActiveControlsFromMap() {
    state.controls = controlsFor(state.enabled ? state.activeId : null);
  }

  function currentControls() {
    if (state.enabled && state.activeId) return controlsFor(state.activeId);
    return normalizeControls(state.controls);
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (!o || typeof o !== "object") return;
      if (typeof o.enabled === "boolean") state.enabled = o.enabled;
      if (typeof o.activeId === "string" || o.activeId === null) state.activeId = o.activeId;
      if (typeof o.customDir === "string" || o.customDir === null) state.customDir = o.customDir;
      if (o.controlsById && typeof o.controlsById === "object") {
        for (var id in o.controlsById) {
          if (Object.prototype.hasOwnProperty.call(o.controlsById, id)) state.controlsById[id] = normalizeControls(o.controlsById[id]);
        }
      } else if (o.controls && typeof o.controls === "object") {
        if (typeof o.activeId === "string" && o.activeId) state.controlsById[o.activeId] = normalizeControls(o.controls);
      }
      syncActiveControlsFromMap();
    } catch (e) { }
  }
  function persistableState() {
    return { enabled: state.enabled, activeId: state.activeId, controlsById: state.controlsById, customDir: state.customDir };
  }
  function saveStateNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { localStorage.setItem(LS_KEY, JSON.stringify(persistableState())); } catch (e) { }
  }
  function saveStateDebounced() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveStateNow, 200);
  }

  function hostCall(action, args) {
    return new Promise(function (resolve, reject) {
      if (!hostConnected) {
        // 宿主心跳到达前允许排队，2 秒后看门狗自然提示未连接
      }
      var id = String(++rpcSeq) + "-" + Date.now();
      pendingRpc[id] = { resolve: resolve, reject: reject };
      try {
        if (!window.__codexDynWallpaperInbox) window.__codexDynWallpaperInbox = [];
        window.__codexDynWallpaperInbox.push(JSON.stringify({ id: id, action: action, args: args || {} }));
      } catch (e) {
        delete pendingRpc[id];
        reject(e);
      }
    });
  }

  function onHostResult(id, ok, value) {
    var entry = pendingRpc[id];
    if (!entry) return;
    delete pendingRpc[id];
    if (ok) entry.resolve(value);
    else entry.reject(new Error(typeof value === "string" ? value : (value && value.message) || "宿主调用失败"));
  }

  function noteHostPing() {
    lastHostPing = Date.now();
    if (!hostConnected) {
      hostConnected = true;
      setStatusNote("");
      if (!catalog && !catalogLoading) loadCatalog(false);
      syncPlayer();
    }
  }

  function surfaceCss() {
    var sel = "html." + ON_CLASS;
    return [
      sel + " [class*=\"app-shell-content-fade\"]:not([class*=\"contents\"]) { opacity: 0 !important; }",
      sel + " { background-color: #14121a !important; }",
      sel + " body { background-color: transparent !important; }",
      sel + " main[data-app-shell-main-surface] { background-color: transparent !important; }",
      sel + " [data-app-shell-surface-backing]::before { background-color: transparent !important; }",
      sel + " [class~=\"electron:bg-surface\"] { background-color: transparent !important; }",
      sel + " div[class~=\"bg-surface\"][class~=\"inset-y-0\"] { background-color: transparent !important; }",
      sel + " main[class~=\"bg-surface\"] { background-color: transparent !important; }",
      sel + " div[class~=\"bg-surface\"][class~=\"absolute\"][class~=\"inset-0\"] { background-color: transparent !important; }",
      sel + " webview[class~=\"bg-surface\"] { background-color: transparent !important; }",
      sel + " [class*=\"ComposerLayoutRoot\"] { box-shadow: none !important; }",
      sel + " [class*=\"footer-\"]::before, " + sel + " [class*=\"footer-\"]::after { background: none !important; }",
      sel + " { --app-shell-sidebar-docked-background: transparent; }",
      sel + " #" + "codex-skin-wallpaper" + " { display: none !important; }"
    ].join("\n");
  }

  var CSS_EXTRA = [
    "#codex-skin-section { max-width: 100% !important; width: 100%; }",
    "#codex-skin-section .cs-card { border-radius: 5px !important; padding: 12px !important; }",
    "#codex-skin-section .cs-card.cs-off { opacity: 1; }",
    "#" + SECTION_ID + " { box-sizing: border-box; color: #DFDFDF; font-size: 13px; margin-bottom: 0; padding: 2px 0 0; }",
    "#" + SECTION_ID + " .cdw-layout { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(240px, 1fr); gap: 12px 18px; align-items: start; padding: 0 2px; }",
    "@media (max-width: 1000px) { #" + SECTION_ID + " .cdw-layout { grid-template-columns: 1fr; } }",
    "#" + SECTION_ID + " .cdw-static-slots { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; }",
    "#" + SECTION_ID + " .cdw-divider { height: 1px; background: rgba(255,255,255,.12); margin: 10px 0; }",
    "#" + SECTION_ID + " .cdw-dyn-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); grid-auto-rows: max-content; gap: 8px; align-content: start; }",
    "#" + SECTION_ID + " .cs-slot { position: relative; display: block; min-width: 0; aspect-ratio: 16 / 9; padding: 0; border: 1px solid rgba(255,255,255,.14); border-radius: 5px; background: rgba(255,255,255,.035); overflow: hidden; cursor: pointer; color: #DFDFDF; font: inherit; text-align: left; transition: border-color .15s ease; }",
    "#" + SECTION_ID + " .cs-slot:hover { border-color: rgba(255,255,255,.3); }",
    "#" + SECTION_ID + " .cs-slot.cs-active { border-color: #5B6BFF; box-shadow: 0 0 0 1px #5B6BFF inset; }",
    "#" + SECTION_ID + " .cs-thumb { position: absolute; inset: 0; background-size: cover; background-position: center; }",
    "#" + SECTION_ID + " .cs-slot .cdw-thumb { position: absolute; inset: 0; display: block; background: rgba(0,0,0,.35); }",
    "#" + SECTION_ID + " .cs-slot .cdw-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }",
    "#" + SECTION_ID + " .cs-thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }",
    "#" + SECTION_ID + " .cs-plus { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 18px; font-weight: 300; color: rgba(255,255,255,.42); }",
    "#" + SECTION_ID + " .cs-del { position: absolute; top: 4px; right: 4px; width: 16px; height: 16px; padding: 0; display: none; align-items: center; justify-content: center; border: 0; border-radius: 4px; background: rgba(0,0,0,.6); color: #F2F4F8; cursor: pointer; }",
    "#" + SECTION_ID + " .cs-slot:hover .cs-del { display: flex; }",
    "#" + SECTION_ID + " .cs-slot .cdw-type { position: absolute; right: 3px; bottom: 3px; padding: 1px 5px; border-radius: 999px; font-size: 10px; line-height: 14px; background: rgba(12,14,20,.82); color: #E6E8F0; }",
    "#" + SECTION_ID + " .cs-slot .cdw-title { display: none; }",
    "#" + SECTION_ID + " .cs-rows { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; align-content: start; }",
    "#" + SECTION_ID + " .cdw-row { display: grid; grid-template-columns: 56px minmax(0, 1fr) 34px; align-items: center; gap: 8px; }",
    "#" + SECTION_ID + " .cs-label { font-size: 13px; line-height: 18px; font-weight: 500; color: #DFDFDF; white-space: nowrap; }",
    "#" + SECTION_ID + " .cs-val { height: 22px; line-height: 22px; text-align: center; font-size: 13px; color: #F2F4F8; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.14); border-radius: 5px; font-variant-numeric: tabular-nums; }",
    "#" + SECTION_ID + " .cs-range { -webkit-appearance: none; appearance: none; width: 100%; height: 22px; background: transparent; cursor: pointer; }",
    "#" + SECTION_ID + " .cs-range::-webkit-slider-runnable-track { height: 3px; border-radius: 999px; background: rgba(255,255,255,.16); }",
    "#" + SECTION_ID + " .cs-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 12px; height: 12px; margin-top: -5px; border: 0; border-radius: 50%; background: #5B6BFF; box-shadow: 0 0 0 1px rgba(0,0,0,.35); }",
    "#" + SECTION_ID + " .cs-range:hover::-webkit-slider-thumb { background: #7C89FF; }",
    "#" + SECTION_ID + " .cdw-pager { display: flex; align-items: center; justify-content: center; gap: 8px; margin: 10px 0 8px; font-size: 12px; color: rgba(255,255,255,.72); white-space: nowrap; }",
    "#" + SECTION_ID + " .cdw-page-btn { width: 26px; height: 24px; border-radius: 5px; border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.06); color: #E6E8F0; cursor: pointer; }",
    "#" + SECTION_ID + " .cdw-page-btn:disabled { opacity: .35; cursor: default; }",
    "#" + SECTION_ID + " .cdw-foot-row { margin-top: 2px; padding-top: 2px; }",
    "#" + SECTION_ID + " .cs-reset { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px; font-size: 13px; color: #DFDFDF; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.14); border-radius: 5px; cursor: pointer; }",
    "#" + SECTION_ID + " .cs-reset:hover { border-color: rgba(255,255,255,.28); }",
    "#" + SECTION_ID + " .cdw-toolbar { display: flex; flex-wrap: nowrap; align-items: center; gap: 8px; padding: 0 2px; }",
    "#" + SECTION_ID + " .cdw-dir { flex: 1 1 auto; min-width: 120px; height: 26px; padding: 0 8px; border-radius: 5px; border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.05); color: #DFDFDF; font-size: 12px; }",
    "#" + SECTION_ID + " .cdw-small-btn { height: 26px; padding: 0 9px; border-radius: 5px; border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.06); color: #DFDFDF; font-size: 12px; cursor: pointer; flex: 0 0 auto; }",
    "#" + SECTION_ID + " .cdw-status { display: none; margin-top: 6px; font-size: 12px; color: rgba(255,255,255,.62); }",
    "#" + SECTION_ID + " .cdw-status.visible { display: block; }",
    "#" + SECTION_ID + " .cdw-status.err { color: #FF9A9A; }",
    "#" + SECTION_ID + " .cdw-empty { grid-column: 1 / -1; padding: 24px 8px; text-align: center; color: rgba(255,255,255,.55); font-size: 12px; }"
  ].join("\n");

  function ensureStyle() {
    var el = document.getElementById(STYLE_ID);
    if (!el) {
      el = document.createElement("style");
      el.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = surfaceCss() + "\n" + CSS_EXTRA;
  }

  function temperatureFilter(t) {
    t = clamp(t, -100, 100);
    var magnitude = Math.abs(t) / 100;
    var hue = t > 0 ? -magnitude * 18 : magnitude * 18;
    return "sepia(" + (magnitude * 0.35) + ") hue-rotate(" + hue + "deg)";
  }
  function applyPlayerStyle() {
    var layer = document.getElementById(LAYER_ID);
    if (!layer || !layer.firstChild) return;
    var blurBox = layer.querySelector(".cdw-blur-box");
    var inner = layer.querySelector(".cdw-pan-box");
    if (!blurBox || !inner) return;
    var c = currentControls();
    var blurPx = clamp(c.blur, 0, 40);
    var zoom = Math.max(1, clamp(c.scale, 50, 150) / 100);
    var offsetX = (50 - clamp(c.positionX, 0, 100)) * (zoom - 1);
    var offsetY = (50 - clamp(c.positionY, 0, 100)) * (zoom - 1);
    var bleed = blurPx > 0 ? Math.ceil(blurPx * 3) + 4 : 0;
    // 高斯模糊独立作用在按 bleed 外扩的容器上，半径不受缩放影响，外扩边缘也不会混入底色。
    blurBox.style.inset = bleed ? ("-" + bleed + "px") : "0px";
    blurBox.style.filter = temperatureFilter(c.temperature) + " saturate(" + (clamp(c.saturation, 0, 200) / 100) +
      ") contrast(" + (clamp(c.contrast, 0, 200) / 100) + ")" + (blurPx > 0 ? " blur(" + blurPx + "px)" : "");
    inner.style.inset = bleed ? ("-" + bleed + "px") : "0px";
    inner.style.width = bleed ? ("calc(100% + " + (bleed * 2) + "px)") : "100%";
    inner.style.height = bleed ? ("calc(100% + " + (bleed * 2) + "px)") : "100%";
    inner.style.transform = "translate(" + offsetX.toFixed(2) + "%, " + offsetY.toFixed(2) + "%) scale(" + zoom + ")";
    inner.style.transformOrigin = "center center";
    layer.style.opacity = String(clamp(c.opacity, 0, 100) / 100);
  }

  function teardownPlayer() {
    if (playerCleanup) {
      try { playerCleanup(); } catch (e) { }
      playerCleanup = null;
    }
    var old = document.getElementById(LAYER_ID);
    if (old) old.remove();
    mountedType = null;
    mountedId = null;
  }

  function syncPlayer() {
    if (disposed) return;
    var root = document.documentElement;
    var active = state.enabled && !!state.activeId && hostConnected;
    if (!active) {
      teardownPlayer();
      root.classList.remove(ON_CLASS);
      return;
    }
    if (mountedId === state.activeId && document.getElementById(LAYER_ID)) {
      applyPlayerStyle();
      return;
    }
    teardownPlayer();
    root.classList.add(ON_CLASS);
    var item = findItem(state.activeId);
    if (!item) {
      root.classList.remove(ON_CLASS);
      setStatusNote("当前动态壁纸不在目录中，可点击「刷新」重新扫描。", true);
      return;
    }
    var layer = document.createElement("div");
    layer.id = LAYER_ID;
    layer.setAttribute("data-type", item.type);
    layer.setAttribute("data-id", item.id);
    layer.style.cssText = "position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden;";
    var blurBox = document.createElement("div");
    blurBox.className = "cdw-blur-box";
    blurBox.style.cssText = "position:absolute;inset:0;pointer-events:none;";
    var inner = document.createElement("div");
    inner.className = "cdw-pan-box";
    inner.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden;";
    blurBox.appendChild(inner);
    layer.appendChild(blurBox);
    document.body.appendChild(layer);

    if (item.type === "video") {
      var video = document.createElement("video");
      video.muted = true;
      video.loop = true;
      video.autoplay = true;
      video.setAttribute("playsinline", "");
      video.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;object-fit:cover;pointer-events:none;background:transparent;";
      video.src = "https://we-wallpaper.local/play/" + encodeURIComponent(item.id);
      inner.appendChild(video);
      mountedType = "video";
      mountedId = item.id;
      var onVisibility = function () {
        if (document.visibilityState === "hidden") video.pause();
        else if (state.enabled && state.activeId === item.id) video.play().catch(function () { });
      };
      document.addEventListener("visibilitychange", onVisibility);
      video.play().catch(function () { });
      playerCleanup = function () {
        document.removeEventListener("visibilitychange", onVisibility);
        try { video.pause(); video.removeAttribute("src"); video.load(); } catch (e) { }
        video.remove();
      };
    } else {
      mountWebLayer(item, inner);
    }
    applyPlayerStyle();
  }

  function mountWebLayer(item, inner) {
    mountedType = "web";
    mountedId = item.id;
    setStatusNote("正在准备网页壁纸「" + item.title + "」…");
    hostCall("prepareWeb", { id: item.id }).then(function (bundle) {
      if (disposed || !state.enabled || state.activeId !== item.id || mountedId !== item.id) return;
      var currentInner = document.getElementById(LAYER_ID) && document.getElementById(LAYER_ID).firstChild;
      if (!currentInner || currentInner !== inner) return;
      var token = "CDW_" + Date.now() + "_" + Math.floor(Math.random() * 100000);
      var iframe = document.createElement("iframe");
      iframe.title = "动态壁纸：" + item.title;
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;
      iframe.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;pointer-events:none;background:#0b0d12;";
      inner.appendChild(iframe);
      iframe.srcdoc = "<!doctype html><html><head><title>" + token + "</title></head><body></body></html>";
      playerCleanup = function () {
        hostCall("teardownWeb", { token: token }).catch(function () { });
        iframe.srcdoc = "";
        iframe.remove();
      };
      runWebMountWithRetry(item.id, token, bundle.bundleId, 0);
    }).catch(function (err) {
      if (disposed || state.activeId !== item.id) return;
      setStatusNote("网页壁纸准备失败：" + (err && err.message || err), true);
    });
  }

  function runWebMountWithRetry(itemId, token, bundleId, attempt) {
    if (disposed || state.activeId !== itemId || mountedId !== itemId) return;
    hostCall("mountWeb", { token: token, bundleId: bundleId }).then(function (result) {
      if (disposed || state.activeId !== itemId) return;
      if (result && result.done) {
        setStatusNote("");
      } else if (attempt < 12) {
        setTimeout(function () { runWebMountWithRetry(itemId, token, bundleId, attempt + 1); }, 400);
      } else {
        setStatusNote("网页壁纸脚本加载超时，已保留基础画面", true);
      }
    }).catch(function (err) {
      if (disposed || state.activeId !== itemId) return;
      if (attempt < 12) setTimeout(function () { runWebMountWithRetry(itemId, token, bundleId, attempt + 1); }, 400);
      else setStatusNote("网页壁纸加载失败：" + (err && err.message || err), true);
    });
  }

  function injectBase(html, baseUrl) {
    var tag = '<base href="' + baseUrl.replace(/"/g, "%22") + '">';
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, function (m) { return m + tag; });
    if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, function (m) { return m + "<head>" + tag + "</head>"; });
    return tag + html;
  }

  function findItem(id) {
    if (!catalog || !catalog.items) return null;
    for (var i = 0; i < catalog.items.length; i++) {
      if (catalog.items[i].id === id) return catalog.items[i];
    }
    return null;
  }

  function loadCatalog(refresh) {
    if (catalogLoading) return;
    catalogLoading = true;
    catalogError = "";
    renderBody();
    hostCall("list", { refresh: !!refresh }).then(function (data) {
      catalogLoading = false;
      catalog = data;
      page = 0;
      renderBody();
      syncPlayer();
    }).catch(function (err) {
      catalogLoading = false;
      catalogError = String(err && err.message || err);
      renderBody();
    });
  }

  function selectDynamic(id) {
    var api = skinApi();
    if (state.enabled && state.activeId === id) {
      // 再点一次当前动态卡片：关闭动态，恢复之前静态壁纸
      state.activeId = null;
      state.enabled = false;
      teardownPlayer();
      if (api) {
        var s = api.getState();
        if (s && s.activeSlot !== null && typeof api.activateSlot === "function") api.activateSlot(s.activeSlot);
      }
    } else {
      state.activeId = id;
      state.enabled = true;
      teardownPlayer();
    }
    syncActiveControlsFromMap();
    saveStateNow();
    renderBody();
    syncPlayer();
  }

  function disableDynamic() {
    if (!state.enabled && !state.activeId) return;
    state.enabled = false;
    state.activeId = null;
    syncActiveControlsFromMap();
    saveStateNow();
    teardownPlayer();
    document.documentElement.classList.remove(ON_CLASS);
    renderBody();
  }

  function resetControls() {
    if (!activeModeIsDynamic()) {
      if (skinApi()) skinApi().resetControls();
      renderControls();
      return;
    }
    var targetId = state.enabled ? state.activeId : null;
    if (targetId) state.controlsById[targetId] = clone(DEFAULT_CONTROLS);
    state.controls = clone(DEFAULT_CONTROLS);
    saveStateNow();
    renderControls();
    applyPlayerStyle();
  }

  function setStatusNote(text, isError) {
    var host = document.getElementById("codex-skin-panel") || document.getElementById(SECTION_ID);
    if (!host) return;
    var el = document.querySelector("#" + SECTION_ID + " .cdw-status");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("visible", !!text);
    el.classList.toggle("err", !!isError);
  }

  function readStaticSlot() {
    try {
      var raw = JSON.parse(localStorage.getItem("codexSkin.v1") || "null");
      return raw && typeof raw.activeSlot === "number" ? raw.activeSlot : null;
    } catch (e) { return null; }
  }

  function checkStaticInteraction() {
    var slot = readStaticSlot();
    var changed = lastStaticActiveSlot !== undefined && slot !== lastStaticActiveSlot && slot !== null;
    lastStaticActiveSlot = slot;
    if (changed && state.enabled) disableDynamic();
  }

  function onDocumentClickCapture(ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    // 合并面板内的静态槽位点击已在 mergedRoot 内处理
    if (t.closest("[data-cdw-merged-root]")) return;
    var slotEl = t.closest(".cs-slot");
    if (!slotEl || t.closest(".cs-del")) return;
    var beforeSlot = readStaticSlot();
    // 注意：动态激活时静态层被 CSS display:none 隐藏，所以不能靠静态层可见性判断；
    // 用静态槽位自己的缩略图是否已填充判断（空槽点击弹出文件框且取消时不关动态）。
    var thumb = slotEl.querySelector(".cs-thumb");
    var bgImage = thumb ? (thumb.style.backgroundImage || "") : "";
    var hasImage = !!bgImage && bgImage !== "none";
    lastStaticActiveSlot = beforeSlot;
    setTimeout(function () {
      if (disposed) return;
      var current = readStaticSlot();
      if (state.enabled && (current !== beforeSlot || hasImage)) disableDynamic();
      lastStaticActiveSlot = current;
    }, 350);
  }

  function findAppearanceContainer() {
    if (!document.getElementById("appearance-theme")) return null;
    var skinSec = document.getElementById("codex-skin-section");
    if (skinSec && skinSec.querySelector(".cs-card")) return skinSec.querySelector(".cs-card");
    return null;
  }

  function renderControls() {
    var host = mergedRoot;
    if (!host) return;
    var activeControls = activeModeIsDynamic() ? currentControls() : staticControlsView();
    CONTROLS.forEach(function (c) {
      var input = host.querySelector('.cs-range[data-key="' + c.key + '"]');
      var box = host.querySelector('.cs-val[data-val="' + c.key + '"]');
      var s = toSlider(c.key, activeControls[c.key]);
      if (input && Number(input.value) !== s) input.value = String(s);
      if (box) box.textContent = String(s);
    });
  }

  var mergedRoot = null;

  function activeModeIsDynamic() {
    return !!(state.enabled && state.activeId);
  }

  function staticControlsView() {
    if (skinApi()) return normalizeControls(skinApi().getState().controls);
    try {
      var o = JSON.parse(localStorage.getItem("codexSkin.v1") || "null");
      if (o && o.controls) return normalizeControls(o.controls);
    } catch (e) { }
    return clone(DEFAULT_CONTROLS);
  }

  function skinApi() {
    var rt = window.__codexSkinRuntime;
    return rt && rt.merged ? rt.merged : null;
  }

  function renderStaticSlots() {
    if (!mergedRoot) return;
    var host = mergedRoot.querySelector(".cdw-static-slots");
    if (!host) return;
    var api = skinApi();
    var skinState = api ? api.getState() : null;
    if (!skinState) {
      try { skinState = JSON.parse(localStorage.getItem("codexSkin.v1") || "null"); } catch (e) { }
    }
    var count = api ? api.slotsCount() : 6;
    var html = "";
    for (var i = 0; i < count; i++) {
      var url = api ? api.getThumbUrl(i) : "";
      var has = !!url;
      var bg = url ? ("url(\"" + url + "\")") : "none";
      var active = !activeModeIsDynamic() && skinState && skinState.activeSlot === i;
      html += '<div class="cs-slot' + (active ? " cs-active" : "") + '" role="button" tabindex="0" data-cdw-static-slot="' + i + '" aria-label="壁纸槽位 ' + (i + 1) + (url ? "，已设置" : "，空") + '">' +
        '<div class="cs-thumb" style="background-image:' + escapeAttr(bg) + '"></div>' +
        '<div class="cs-plus" style="' + (has ? "display:none" : "") + '">+</div>' +
        '<button type="button" class="cs-del" data-cdw-del-slot="' + i + '" title="删除壁纸" aria-label="删除壁纸 ' + (i + 1) + '">' + TRASH_SVG_SMALL + "</button></div>";
    }
    host.innerHTML = html;
  }

  var TRASH_SVG_SMALL = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>';

  function renderBody() {
    var host = mergedRoot;
    if (!host) return;
    var grid = host.querySelector(".cdw-grid");
    var pagerInfo = host.querySelector(".cdw-page-info");
    var prevBtn = host.querySelector('.cdw-page-btn[data-dir="-1"]');
    var nextBtn = host.querySelector('.cdw-page-btn[data-dir="1"]');
    var dirInput = host.querySelector(".cdw-dir");
    renderStaticSlots();
    if (dirInput && document.activeElement !== dirInput) {
      // 输入框内直接展示当前探测到的 Wallpaper Engine 路径；用户改过目录则显示自定义路径
      var rawDir = (catalog && (catalog.customDir || catalog.directory)) || "";
      dirInput.value = rawDir.replace(/^([a-z]):\\/, function (m, letter) { return letter.toUpperCase() + ":\\"; });
      dirInput.placeholder = "D:\\steam\\steamapps\\common\\wallpaper_engine";
    }
    if (!grid) return;
    if (catalogLoading && !catalog) {
      grid.innerHTML = '<div class="cdw-empty">正在扫描 Wallpaper Engine 壁纸目录…</div>';
      pagerInfo.textContent = "加载中";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    if (catalogError && !catalog) {
      grid.innerHTML = '<div class="cdw-empty">' + escapeText("加载失败：" + catalogError) + "</div>";
      pagerInfo.textContent = "0 个";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    var items = (catalog && catalog.items) || [];
    if (!items.length) {
      grid.innerHTML = '<div class="cdw-empty">未找到可内嵌播放的动态壁纸（支持视频与网页类，需安装 Wallpaper Engine 或在下方指定目录）。</div>';
      pagerInfo.textContent = "第 1 / 1 页 · 共 0 个";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    var pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    if (page >= pageCount) page = pageCount - 1;
    if (page < 0) page = 0;
    var slice = items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    var html = "";
    for (var i = 0; i < slice.length; i++) {
      var it = slice[i];
      var active = state.activeId === it.id && state.enabled;
      var typeLabel = it.type === "web" ? "网页" : "视频";
      html += '<button type="button" class="cs-slot cdw-card' + (active ? " cs-active" : "") + '" data-id="' + escapeAttr(it.id) + '" data-active="' + (active ? "true" : "false") +
        '" aria-pressed="' + (active ? "true" : "false") + '" title="' + escapeAttr(it.title) + '">' +
        '<span class="cdw-thumb">' +
        (it.previewUrl ? '<img loading="lazy" alt="" src="' + escapeAttr(it.previewUrl) + '">' : '<span class="cdw-thumb-fallback">无预览图</span>') +
        '<span class="cdw-type">' + typeLabel + "</span></span>" +
        '<span class="cdw-title">' + escapeText(it.title) + "</span></button>";
    }
    grid.innerHTML = html;
    pagerInfo.textContent = "第 " + (page + 1) + " / " + pageCount + " 页 · 共 " + items.length + " 个" +
      (catalog && catalog.excludedCount ? "（跳过 " + catalog.excludedCount + " 个场景类）" : "");
    prevBtn.disabled = page <= 0;
    nextBtn.disabled = page >= pageCount - 1;
    renderControls();
    setStatusNote("");
  }

  function escapeText(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }
  function escapeAttr(s) { return escapeText(s); }

  function buildSection() {
    var root = document.createElement("div");
    root.id = SECTION_ID;
    root.setAttribute("data-cdw-merged-root", "1");
    var meta = skinApi() ? skinApi().controlsMeta() : CONTROLS;
    root.innerHTML =
      '<div class="cdw-layout">' +
        '<div class="cdw-left">' +
          '<div class="cdw-static-slots cs-slots"></div>' +
          '<div class="cdw-divider"></div>' +
          '<div class="cdw-grid cdw-dyn-grid"></div>' +
        '</div>' +
        '<div class="cdw-side"><div class="cs-rows cdw-rows"></div></div>' +
      '</div>' +
      '<div class="cdw-pager"><button type="button" class="cdw-page-btn" data-dir="-1" aria-label="上一页">‹</button>' +
      '<span class="cdw-page-info"></span>' +
      '<button type="button" class="cdw-page-btn" data-dir="1" aria-label="下一页">›</button></div>' +
      '<div class="cdw-foot-row">' +
        '<div class="cdw-toolbar">' +
          '<input type="text" class="cdw-dir" aria-label="Wallpaper Engine 目录" spellcheck="false">' +
          '<button type="button" class="cdw-small-btn cdw-set-dir">应用目录</button>' +
          '<button type="button" class="cdw-small-btn cdw-auto-dir">自动探测</button>' +
          '<button type="button" class="cs-reset cdw-reset">↺ 恢复默认</button>' +
        '</div>' +
        '<div class="cdw-status"></div>' +
      '</div>';
    var controlsHost = root.querySelector(".cdw-rows");
    meta.forEach(function (c) {
      var row = document.createElement("div");
      row.className = "cdw-row";
      row.innerHTML = '<div class="cs-label">' + c.label + '</div><input type="range" class="cs-range cdw-range" min="0" max="100" step="1" data-key="' +
        c.key + '" aria-label="' + c.label + '"><div class="cs-val cdw-val" data-val="' + c.key + '"></div>';
      controlsHost.appendChild(row);
    });
    root.addEventListener("click", function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var delBtn = t.closest("[data-cdw-del-slot]");
      if (delBtn) {
        ev.stopPropagation();
        var dIdx = Number(delBtn.getAttribute("data-cdw-del-slot"));
        if (skinApi()) skinApi().deleteSlot(dIdx);
        setTimeout(renderStaticSlots, 100);
        return;
      }
      var stSlot = t.closest("[data-cdw-static-slot]");
      if (stSlot) {
        var idx = Number(stSlot.getAttribute("data-cdw-static-slot"));
        disableDynamic();
        var api = skinApi();
        if (api) {
          api.activateSlot(idx);
          if (api.getThumbUrl(idx)) api.activateSlot(idx); else api.pickFile(idx);
          api.refreshSlots();
        }
        renderBody();
        return;
      }
      var card = t.closest(".cdw-card");
      if (card) { selectDynamic(card.getAttribute("data-id")); return; }
      var pg = t.closest(".cdw-page-btn");
      if (pg && !pg.disabled) { page += Number(pg.getAttribute("data-dir")); renderBody(); return; }
      if (t.closest(".cdw-reset")) { resetControls(); return; }
      if (t.closest(".cdw-auto-dir")) {
        hostCall("setDir", { customDir: null }).then(function () { dirInput.value = ""; loadCatalog(true); }).catch(function (e) { setStatusNote("设置失败：" + (e.message || e), true); });
        return;
      }
      if (t.closest(".cdw-set-dir")) {
        var input = root.querySelector(".cdw-dir");
        var val = input ? input.value.trim() : "";
        // 输入框里如果仍是自动探测出来的目录（不是用户手动改的自定义路径），直接触发一次刷新即可，避免把自动路径写成固定 customDir
        var isAutoDisplay = !!(catalog && !catalog.customDir && val === catalog.directory);
        hostCall("setDir", { customDir: isAutoDisplay ? null : (val || null) }).then(function (res) {
          if (res && res.error) { setStatusNote(res.error, true); return; }
          loadCatalog(true);
        }).catch(function (e) { setStatusNote("目录读取失败：" + (e.message || e), true); });
      }
    });
    root.addEventListener("input", function (ev) {
      ev.stopPropagation();
      var input = ev.target;
      if (!input || !input.classList || !input.classList.contains("cs-range")) return;
      var key = input.getAttribute("data-key");
      if (!activeModeIsDynamic()) {
        var nextStatic = fromSlider(key, Number(input.value));
        if (skinApi()) skinApi().setControls(Object.assign(staticControlsView(), { [key]: nextStatic }));
        var sbox = root.querySelector('.cs-val[data-val="' + key + '"]');
        if (sbox) sbox.textContent = String(toSlider(key, nextStatic));
        return;
      }
      var nextVal = fromSlider(key, Number(input.value));
      state.controls[key] = nextVal;
      if (state.activeId) {
        if (!state.controlsById[state.activeId]) state.controlsById[state.activeId] = clone(DEFAULT_CONTROLS);
        state.controlsById[state.activeId][key] = nextVal;
      }
      var box = root.querySelector('.cs-val[data-val="' + key + '"]');
      if (box) box.textContent = String(toSlider(key, nextVal));
      saveStateDebounced();
      applyPlayerStyle();
    });
    return root;
  }

  function alignGap() {
    // 合并模式下 section 直接挂在皮肤卡片内，由卡片内部布局决定间距
  }

  function ensureSection() {
    // 1. 若独立区块残留（旧版），一律清理
    var existing = document.getElementById(SECTION_ID);
    var card = findAppearanceContainer();
    if (!card) {
      if (existing) existing.remove();
      if (mergedRoot) mergedRoot = null;
      return;
    }
    // 隐藏旧的 5 槽独立面板（保留 DOM 供 skin.js 内部同步更新缩略图 URL 与状态）
    var oldPanel = document.getElementById("codex-skin-panel");
    if (oldPanel && oldPanel.parentElement === card) {
      oldPanel.style.display = "none";
      oldPanel.setAttribute("data-cdw-hidden-legacy", "1");
    }
    var cardFoot = card.querySelector(".cs-foot");
    if (!existing || existing.parentElement !== card) {
      if (existing) existing.remove();
      var section = buildSection();
      card.insertBefore(section, card.firstChild);
      mergedRoot = section;
      renderBody();
      if (!catalog && !catalogLoading && hostConnected) loadCatalog(false);
    } else {
      mergedRoot = existing;
      if (!catalog && !catalogLoading && hostConnected) loadCatalog(false);
    }
    void cardFoot;
  }

  function sync() {
    if (disposed) return;
    ensureStyle();
    ensureSection();
  }
  function scheduleSync() {
    if (disposed || syncTimer) return;
    syncTimer = setTimeout(function () {
      syncTimer = null;
      try { sync(); } catch (e) { }
    }, 150);
  }

  function start() {
    loadState();
    ensureStyle();
    observer = new MutationObserver(function () { scheduleSync(); });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    scheduleSync();
    try { lastStaticActiveSlot = readStaticSlot(); } catch (e) { lastStaticActiveSlot = null; }
    document.addEventListener("click", onDocumentClickCapture, true);
    staticPollTimer = setInterval(checkStaticInteraction, 1000);
    watchdogTimer = setInterval(function () {
      if (disposed) return;
      if (Date.now() - lastHostPing > HOST_TIMEOUT_MS) {
        if (hostConnected) {
          hostConnected = false;
          teardownPlayer();
          document.documentElement.classList.remove(ON_CLASS);
          setStatusNote("动态壁纸宿主已断开，已暂停播放并恢复静态壁纸。", true);
        }
      }
    }, 4000);
  }

  window[GLOBAL_KEY] = {
    version: VERSION,
    mergedMode: true,
    ensure: function () { scheduleSync(); },
    refreshMergedSlots: function () { renderStaticSlots(); },
    ping: function () { noteHostPing(); },
    onHostResult: onHostResult,
    getState: function () { return { state: clone(state), mountedType: mountedType, mountedId: mountedId, page: page, catalogCount: catalog && catalog.items ? catalog.items.length : 0 }; },
    shutdown: function () {
      disposed = true;
      saveStateNow();
      if (observer) { observer.disconnect(); observer = null; }
      document.removeEventListener("click", onDocumentClickCapture, true);
      if (staticPollTimer) { clearInterval(staticPollTimer); staticPollTimer = null; }
      if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
      teardownPlayer();
      document.documentElement.classList.remove(ON_CLASS);
      [SECTION_ID, STYLE_ID].forEach(function (id) {
        var node = document.getElementById(id);
        if (node) node.remove();
      });
      pendingRpc = {};
      try { delete window[GLOBAL_KEY]; } catch (e) { window[GLOBAL_KEY] = undefined; }
    },
    dispose: function () { this.shutdown(); },
    toSlider: toSlider,
    fromSlider: fromSlider
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();
