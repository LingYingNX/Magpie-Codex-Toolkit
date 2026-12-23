/* TokenLens 官方 Codex 宿主适配层（renderer 侧）。
 *
 * 背景：Codex++ 宿主已删除，官方 Codex 没有 codexPlus / __codexSessionDeleteBridge 路由。
 * 但官方 Codex 原生提供了 tokenlens.js 需要的三样东西：
 *   1. appServices.httpFetch —— Magpie 用量查询（tokenlens.js 自带解析器已能找到，无需适配）
 *   2. mcp-notification 事件流 —— thread/tokenUsage/updated 等（tokenlens.js 原生就能吃）
 *   3. renderer DOM 线程标识 —— [data-above-composer-conversation-id]（tokenlens.js 原生就能读）
 * 只剩两处宿主路由要补：/thread-usage-history（要读磁盘 rollout）与 /thread-usage-live。
 *
 * 本文件不改动 window.electronBridge：官方 bridge 明确拒绝裸 fetch，
 * tokenlens.js 的 appServices 解析器已能在官方 Codex 里找到 httpFetch。
 */
(() => {
  if (window.__tokenlensStandalone === 3) return;
  window.__tokenlensStandalone = 3;

  const hostCalls = new Map();
  let nextHostId = 0;

  // 宿主（Node 侧 CDP 进程）用 Runtime.addBinding 注入这个函数。
  window.__tokenlensHostResult = (id, ok, payload) => {
    const entry = hostCalls.get(id);
    if (!entry) return;
    hostCalls.delete(id);
    if (ok) entry.resolve(payload);
    else entry.reject(new Error(String(payload)));
  };

  // 宿主死了（进程被杀、CDP 断了）就再也没有回包，promise 会永久挂着，
  // 上层的 liveContextPromises 会一直占位，实时上下文再也不刷新。
  const hostCallTimeoutMs = 15000;

  function callHost(route, args) {
    return new Promise((resolve, reject) => {
      const binding = window.__tokenlensHostBinding;
      if (typeof binding !== "function") {
        reject(new Error("standalone: 宿主桥接未就绪"));
        return;
      }
      const id = "h" + (nextHostId += 1) + "-" + Date.now();
      const timer = setTimeout(() => {
        hostCalls.delete(id);
        reject(new Error("standalone: 宿主无响应 " + route));
      }, hostCallTimeoutMs);
      hostCalls.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        binding(JSON.stringify({ id, route, args: args || {} }));
      } catch (error) {
        clearTimeout(timer);
        hostCalls.delete(id);
        reject(error);
      }
    });
  }

  // 实时上下文：官方 Codex 直接把 thread/tokenUsage/updated 推给 renderer，
  // 这里记下最近一次的用量，/thread-usage-live 直接回答，不用再问宿主。
  const liveUsage = new Map();

  const rememberUsage = (payload) => {
    const usage = payload?.tokenUsage || payload?.token_usage;
    const threadId = String(payload?.threadId ?? payload?.thread_id ?? "").replace(/^local:/, "");
    if (!threadId || !usage?.last) return;
    const last = usage.last;
    // 上下文占用取「本次调用」的 token 数（last），不是线程累计量（total）。
    // 用累计量会让占用率直接顶到 100%。
    const contextTokens = Number(last?.totalTokens ?? last?.total_tokens);
    const contextWindow = Number(usage.modelContextWindow ?? usage.model_context_window);
    if (!Number.isFinite(contextTokens) || !(contextWindow > 0)) return;
    liveUsage.delete(threadId);
    liveUsage.set(threadId, { total_tokens: contextTokens, context_window: contextWindow, at: Date.now() });
    if (liveUsage.size > 100) liveUsage.delete(liveUsage.keys().next().value);
  };

  window.addEventListener("message", (event) => {
    const data = event?.data;
    if (data?.type !== "mcp-notification") return;
    if (data.hostId && data.hostId !== "local") return;
    if (data.method !== "thread/tokenUsage/updated") return;
    rememberUsage(data.params || {});
  }, true);

  const route = (name, args) => {
    if (name === "/settings/get") {
      return Promise.resolve({ codexAppUsageStatusLine: true });
    }
    if (name === "/thread-usage-live") {
      const saved = liveUsage.get(String(args?.session_id ?? "").replace(/^local:/, ""));
      if (saved && Date.now() - saved.at < 4000 && !args?.turn_id) {
        return Promise.resolve({
          status: "ok",
          events: [saved],
        });
      }
      // 页面刚刷新时还没收到任何用量事件，live 上下文是空的。
      // 回落到宿主的历史路由取最后一条：那是线程最后的上下文占用与窗口。
      return callHost("/thread-usage-live", args);
    }
    if (name === "/thread-usage-history") {
      return callHost(name, args);
    }
    return Promise.reject(new Error("standalone: 不支持的宿主路由 " + name));
  };

  if (!window.codexPlus || window.codexPlus.version === "standalone-official-codex") window.codexPlus = {
    version: "standalone-official-codex",
    call: (name, args) => route(name, args),
    onCleanup() {},
  };

  window.__codexSessionDeleteBridge = (name, args) => route(name, args);
})();
