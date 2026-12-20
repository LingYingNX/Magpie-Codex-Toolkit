/* Codex 斜杠技能 — 把本地 Skills 并入 / 菜单，$ 触发保持原样
 * 移植自 SkillBox（skills快捷调用）的 slash-skills.js；KEY 改成插件自己的，
 * 这样与 SkillBox 仍在运行的宿主互不顶替（两个包装都按 id 去重，不会出重复项）。 */
(function () {
  "use strict";
  var VERSION = "1.0.1";
  var KEY = "__codexToolboxSlash";

  var old = window[KEY];
  if (old && old.version === VERSION) { if (old.refresh) old.refresh(); return; }
  if (old && old.uninstall) { try { old.uninstall(); } catch (e) { } }

  var cache = { qc: null, qcAt: 0, items: null, itemsAt: 0, warmAt: 0 };
  var origFilter = Array.prototype.filter;

  function looksLikeCommands(a) {
    if (!a || a.length < 3) return false;
    for (var i = 0; i < 3; i++) {
      var x = a[i];
      if (!x || typeof x.id !== "string" || typeof x.title !== "string") return false;
      if (x.triggers !== undefined && !Array.isArray(x.triggers)) return false;
    }
    return true;
  }

  /* 命令列表的过滤发生在 React 渲染里；命中后从 React Query 缓存取 skills/list 数据 */
  function findQueryClient() {
    if (cache.qc && Date.now() - cache.qcAt < 4000) return cache.qc;
    var els = document.querySelectorAll("*"), found = null;
    for (var i = 0; i < els.length && !found; i++) {
      var names = Object.getOwnPropertyNames(els[i]);
      for (var j = 0; j < names.length; j++) {
        if (names[j].indexOf("__reactContainer") !== 0) continue;
        var stack = [els[i][names[j]]];
        while (stack.length && !found) {
          var fiber = stack.pop();
          if (!fiber) continue;
          var props = fiber.memoizedProps;
          try {
            if (props && typeof props === "object" && props.client && typeof props.client.getQueryCache === "function") { found = props.client; break; }
          } catch (e) { }
          if (fiber.sibling) stack.push(fiber.sibling);
          if (fiber.child) stack.push(fiber.child);
        }
        if (found) break;
      }
    }
    cache.qc = found; cache.qcAt = Date.now();
    return found;
  }

  function findController() {
    var pms = document.querySelectorAll(".ProseMirror");
    for (var i = 0; i < pms.length; i++) {
      var el = pms[i];
      if (!el.getBoundingClientRect().width) continue;
      var parent = el.parentElement;
      if (!parent) continue;
      var names = Object.getOwnPropertyNames(parent), key = null;
      for (var j = 0; j < names.length; j++) if (names[j].indexOf("__reactFiber") === 0) { key = names[j]; break; }
      if (!key) continue;
      var fiber = parent[key];
      while (fiber) {
        var props = fiber.memoizedProps;
        if (props && props.composerController) return props.composerController;
        fiber = fiber.return;
      }
    }
    return null;
  }

  function skillTitle(skill) {
    var name = skill && skill.interface && skill.interface.displayName;
    return typeof name === "string" && name.trim() ? name.trim() : skill.name;
  }

  function skillItem(skill) {
    return {
      id: "skill:" + skill.path,
      title: skillTitle(skill),
      description: skill.description,
      triggers: ["/"],
      requiresEmptyComposer: false,
      group: "Skills",
      searchAliases: [skill.name],
      onSelect: function () {
        var controller = findController();
        if (controller && typeof controller.insertSkillMentionAtSelection === "function") controller.insertSkillMentionAtSelection(skill);
      }
    };
  }

  function loadItems() {
    var now = Date.now();
    if (cache.items && now - cache.itemsAt < 1500) return cache.items;
    var qc = findQueryClient();
    if (!qc) return cache.items;
    var best = null;
    var queries = qc.getQueryCache().getAll();
    for (var i = 0; i < queries.length; i++) {
      var q = queries[i], key = q.queryKey;
      if (!Array.isArray(key) || key[0] !== "skills" || q.state.status !== "success" || !q.state.data) continue;
      var groups = q.state.data.data;
      if (!Array.isArray(groups)) continue;
      var at = q.state.dataUpdatedAt || 0;
      if (!best || at > best.at) best = { at: at, groups: groups };
    }
    if (!best) {
      /* 首次打开 / 菜单时 skills/list 可能还没被触发：主动拉一次已存在的查询 */
      var pending = [];
      for (var j = 0; j < queries.length; j++) {
        var pq = queries[j], pk = pq.queryKey;
        if (Array.isArray(pk) && pk[0] === "skills" && pq.state.status === "pending" && typeof pq.fetch === "function") pending.push(pq);
      }
      if (pending.length && now - cache.warmAt > 8000) {
        cache.warmAt = now;
        pending.slice(0, 2).forEach(function (pq) { try { pq.fetch().catch(function () { }); } catch (e) { } });
      }
      return cache.items;
    }
    var items = [];
    var seenPaths = {};
    best.groups.forEach(function (group) {
      (group.skills || []).forEach(function (skill) {
        if (skill.enabled === false || !skill.path) return;
        /* skills/list 按 cwd 返回多组，同一用户技能会在每组里重复出现 */
        if (seenPaths[skill.path]) return;
        seenPaths[skill.path] = true;
        items.push(skillItem(skill));
      });
    });
    cache.items = items; cache.itemsAt = now;
    return items;
  }

  function wrappedFilter(callback, thisArg) {
    var out = origFilter.call(this, callback, thisArg);
    try {
      if (out && typeof callback === "function" && looksLikeCommands(this)) {
        var src = String(callback);
        if (src.indexOf("requiresEmptyComposer") >= 0 || (src.indexOf("triggers") >= 0 && src.indexOf("includes(") >= 0)) {
          var items = loadItems();
          if (items && items.length) {
            var seen = {}, i;
            for (i = 0; i < out.length; i++) if (out[i] && typeof out[i].id === "string") seen[out[i].id] = true;
            for (i = 0; i < items.length; i++) {
              var item = items[i];
              if (seen[item.id]) continue;
              var ok = false;
              try { ok = !!callback(item); } catch (e) { }
              if (ok) out.push(item);
            }
          }
        }
      }
    } catch (e) { }
    return out;
  }

  Array.prototype.filter = wrappedFilter;
  window[KEY] = {
    version: VERSION,
    status: function () { return { version: VERSION, items: (loadItems() || []).length }; },
    refresh: function () {
      cache.qc = null; cache.qcAt = 0;
      cache.items = null; cache.itemsAt = 0;
      cache.warmAt = 0;
    },
    uninstall: function () {
      if (Array.prototype.filter === wrappedFilter) Array.prototype.filter = origFilter;
      try { delete window[KEY]; } catch (e) { }
    }
  };
})();
