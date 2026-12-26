import assert from "node:assert/strict";
import http from "node:http";

// 只读诊断 Codex 桌面斜杠菜单技能来源：不遍历 webpack 大脚本、不拉取图片资源。
// 用法:
//   node tools/inspect-codex-skills.mjs [技能名] [--port 9229]
// 纯函数 collectCachedSkills / findDuplicatesByName / assertNoDuplicateSkillName 供 node --test 断言。

export function normalizePath(value) {
  return String(value || "").replace(/\\/g, "/").toLowerCase();
}

export function collectCachedSkills(skillQueries) {
  const byPath = new Map();
  for (const query of skillQueries) {
    for (const group of query.groups || []) {
      for (const skill of group.skills || []) {
        if (!skill || !skill.path) continue;
        const key = normalizePath(skill.path);
        if (!byPath.has(key)) {
          byPath.set(key, {
            name: skill.name,
            path: skill.path,
            enabled: skill.enabled !== false,
            cwds: [],
          });
        }
        if (group.cwd && !byPath.get(key).cwds.includes(group.cwd)) byPath.get(key).cwds.push(group.cwd);
      }
    }
  }
  return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

export function findDuplicatesByName(skills) {
  const byName = new Map();
  for (const skill of skills) {
    if (skill.enabled === false) continue;
    if (!byName.has(skill.name)) byName.set(skill.name, []);
    byName.get(skill.name).push(skill);
  }
  return Object.fromEntries([...byName.entries()].filter(([, items]) => items.length > 1));
}

export function assertNoDuplicateSkillName(skills, expectedName) {
  const matches = skills.filter((skill) => skill.name === expectedName && skill.enabled !== false);
  assert.equal(
    matches.length <= 1,
    true,
    `duplicate enabled skill "${expectedName}":\n${matches.map((m) => `  - ${m.path}`).join("\n")}`
  );
}

export function buildCdpProbeExpression(filterName) {
  const name = JSON.stringify(filterName || "");
  return `(async () => {
    const safe = (value, max = 120) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return text.length > max ? text.slice(0, max) + "..." : text;
    };
    const attachedScripts = ["__codexSlashSkills", "__codexToolboxSlash"]
      .filter((key) => window[key])
      .map((key) => ({ key, version: window[key].version || null }));

    const els = document.querySelectorAll("*");
    let qc = null;
    for (let i = 0; i < els.length && !qc; i++) {
      const el = els[i];
      const k = Object.getOwnPropertyNames(el).find((n) => n.startsWith("__reactFiber"));
      if (!k) continue;
      const stack = [el[k]];
      let steps = 0;
      while (stack.length && !qc && steps < 30000) {
        steps++;
        const f = stack.pop();
        if (!f) continue;
        const mp = f.memoizedProps;
        if (mp && typeof mp === "object") {
          if (mp.client && typeof mp.client.getQueryCache === "function") { qc = mp.client; break; }
          if (mp.queryClient && typeof mp.queryClient.getQueryCache === "function") { qc = mp.queryClient; break; }
        }
        if (f.child) stack.push(f.child);
        if (f.sibling) stack.push(f.sibling);
      }
    }
    if (!qc) return { attachedScripts, error: "QueryClient not found" };

    await qc.refetchQueries({ predicate: (q) => Array.isArray(q.queryKey) && q.queryKey[0] === "skills" && q.state.status === "success" });
    const skillQueries = [];
    const filterName = ${name};
    for (const q of qc.getQueryCache().getAll()) {
      const key = q.queryKey;
      if (!Array.isArray(key) || key[0] !== "skills") continue;
      if (q.state.status !== "success" || !q.state.data || !Array.isArray(q.state.data.data)) continue;
      const groups = q.state.data.data.map((g) => ({
        cwd: g.cwd || "",
        skills: (g.skills || []).filter((s) => !filterName || s.name === filterName)
          .map((s) => ({ name: s.name, path: s.path, enabled: s.enabled !== false }))
      }));
      skillQueries.push({ key: safe(key), updatedAt: q.state.dataUpdatedAt || 0, groups });
    }
    return { attachedScripts, skillQueries };
  })()`;
}

function getJson(port, pathName) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: pathName, timeout: 3000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("CDP HTTP timeout")));
  });
}

export async function inspectLiveSkills({ port = 9229, filterName = "" } = {}) {
  const targets = await getJson(port, "/json");
  const page = targets.find((t) => t.type === "page" && String(t.url || "").startsWith("app://"))
    || targets.find((t) => t.type === "page");
  if (!page) throw new Error(`no CDP page target on 127.0.0.1:${port}`);

  const ws = new WebSocket(page.webSocketDebuggerUrl, { headers: { Origin: "http://127.0.0.1" } });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  try {
    const id = 1;
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP evaluate timeout")), 15000);
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== id) return;
        clearTimeout(timer);
        if (msg.error || msg.result?.exceptionDetails) {
          reject(new Error(JSON.stringify(msg.error || msg.result.exceptionDetails).slice(0, 400)));
        } else {
          resolve(msg.result.result.value);
        }
      });
    });
    ws.send(JSON.stringify({
      id,
      method: "Runtime.evaluate",
      params: { expression: buildCdpProbeExpression(filterName), returnByValue: true, awaitPromise: true },
    }));
    return await responsePromise;
  } finally {
    ws.close();
  }
}

const isMain = process.argv[1] && import.meta.filename === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 9229;
  const filterName = args.find((a, i) => !a.startsWith("--") && (portIdx < 0 || i !== portIdx + 1)) || "";
  try {
    const raw = await inspectLiveSkills({ port, filterName });
    const unique = collectCachedSkills(raw.skillQueries || []);
    const duplicates = findDuplicatesByName(unique);
    console.log(JSON.stringify({
      attachedScripts: raw.attachedScripts,
      error: raw.error || null,
      uniqueSkillCount: unique.length,
      duplicates,
      matchedPaths: filterName ? unique.filter((s) => s.name === filterName) : undefined,
    }, null, 2));
    if (filterName) assertNoDuplicateSkillName(unique, filterName);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exit(1);
  }
}
