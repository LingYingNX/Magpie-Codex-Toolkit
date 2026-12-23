import { execFile } from "node:child_process";
import fs from "node:fs";

// 分支菜单旁的「+/− 行数 · 未提交文件数」徽标数据源。
// 客户端原生分支菜单只显示未提交文件数（status-summary），从不显示行数；
// 行数统计（branch-diff-stats）只接在代码审查面板。这里在面板进程用本地
// git 直接算，经 takeover 的 CDP 连接推给渲染器，不走假后端、不新增端口。
// 全部异步 execFile：面板宿主里任何同步子进程都会让 magpie 判宿主无响应。

function git(cwd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      resolve(error ? null : String(stdout || ""));
    });
  });
}

export function parseShortstat(text) {
  if (!text) return { additions: 0, deletions: 0 };
  const add = text.match(/(\d+) insertion/);
  const del = text.match(/(\d+) deletion/);
  return { additions: add ? Number(add[1]) : 0, deletions: del ? Number(del[1]) : 0 };
}

export function parsePorcelain(text) {
  let tracked = 0, untracked = 0;
  for (const line of String(text || "").split("\n")) {
    if (!line) continue;
    if (line.startsWith("??")) untracked += 1;
    else tracked += 1;
  }
  return { tracked, untracked, files: tracked + untracked };
}

// 从渲染器挑「当前会话的 git 仓库根」：优先分支按钮 fiber 里的 cwd/gitRoot
// （就是用户正看的会话），回落 React Query 缓存里最近的 git metadata root。
// 只读，不触发任何请求。用字符串数组 join 构造，避免嵌套模板字面量插值。
export const DETECT_REPO_EXPRESSION = [
  "(()=>{try{",
  // 1) composer fiber：当前会话的 workspace root（项目/非项目会话都有，最可靠）
  "var seed=Array.prototype.slice.call(document.querySelectorAll('[data-composer-navigation-target]')).find(function(e){return e.getBoundingClientRect().width>0;})||Array.prototype.slice.call(document.querySelectorAll('[class*=ComposerLayoutRoot]')).find(function(e){return e.getBoundingClientRect().height>0;})||document.querySelector('[class*=\\\"footer-\\\"]');",
  "if(seed){var sk=Object.keys(seed).find(function(x){return x.indexOf('__reactFiber$')===0;});",
  "if(sk){var sf=seed[sk];var sd=0;",
  "while(sf&&sd<80){var sp=sf.memoizedProps;",
  "if(sp&&typeof sp==='object'){",
  "if(typeof sp.gitRootForStartingState==='string'&&sp.gitRootForStartingState)return sp.gitRootForStartingState;",
  "if(typeof sp.worktreeEnvironmentWorkspaceRoot==='string'&&sp.worktreeEnvironmentWorkspaceRoot)return sp.worktreeEnvironmentWorkspaceRoot;",
  "if(typeof sp.cwd==='string'&&sp.cwd)return sp.cwd;}",
  "sf=sf.return;sd++;}}}",
  // 2) 分支按钮 fiber 的 cwd/gitRoot
  "var anchor=document.querySelector('[data-composer-navigation-target=\"branch\"]');",
  "if(anchor){var ak=Object.keys(anchor).find(function(k){return k.indexOf('__reactFiber$')===0;});",
  "if(ak){var f=anchor[ak];var d=0;",
  "while(f&&d<40){var p=f.memoizedProps;",
  "if(p&&typeof p==='object'){if(typeof p.cwd==='string'&&p.cwd)return p.cwd;if(typeof p.gitRoot==='string'&&p.gitRoot)return p.gitRoot;}",
  "f=f.return;d++;}}}",
  // 3) 回落：Query 缓存最近的 git metadata root
  "var root=document.getElementById('root');if(!root)return null;",
  "var key=Object.keys(root).find(function(k){return k.indexOf('__reactContainer$')===0||k.indexOf('__reactFiber$')===0;});",
  "if(!key)return null;",
  "var fiber=root[key];var qc=null;var seen=new Set();var stack=[fiber];var steps=0;",
  "while(stack.length&&steps<20000){var fb=stack.pop();steps++;if(!fb||seen.has(fb))continue;seen.add(fb);",
  "var objs=[fb.memoizedProps,fb.memoizedState,fb.stateNode];",
  "for(var i=0;i<objs.length;i++){var o=objs[i];if(o&&typeof o==='object'){",
  "if(typeof o.getQueryCache==='function'&&typeof o.fetchQuery==='function'){qc=o;break;}",
  "if(o.queryClient&&typeof o.queryClient.getQueryCache==='function'){qc=o.queryClient;break;}}}",
  "if(qc)break;if(fb.child)stack.push(fb.child);if(fb.sibling)stack.push(fb.sibling);}",
  "if(!qc)return null;",
  "var all=qc.getQueryCache().getAll();var roots=[];",
  "for(var j=0;j<all.length;j++){var q=all[j];var k=q.queryKey;",
  "if(Array.isArray(k)&&k[0]==='git'&&k[1]==='metadata'&&q.state.data&&q.state.data.root){roots.push(String(q.state.data.root));}}",
  "if(!roots.length)return null;",
  "var uniq=Array.from(new Set(roots));return uniq[uniq.length-1];",
  "}catch(e){return null;}})()"
].join("");

export async function repoStats(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) return null;
  const repo = root.trim();
  const [branch, stat, porcelain, upstream] = await Promise.all([
    git(repo, ["branch", "--show-current"]),
    git(repo, ["diff", "--shortstat", "HEAD"]),
    git(repo, ["status", "--porcelain"]),
    git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
  ]);
  const counts = parsePorcelain(porcelain);
  const working = parseShortstat(stat);
  let ahead = 0, behind = 0, vsUpstream = null;
  const up = upstream && upstream.trim();
  if (up && !up.includes("@{u}")) {
    const ab = await git(repo, ["rev-list", "--left-right", "--count", "HEAD..." + up]);
    if (ab) {
      const parts = ab.trim().split(/\s+/);
      ahead = Number(parts[0]) || 0;
      behind = Number(parts[1]) || 0;
    }
    const upStat = await git(repo, ["diff", "--shortstat", up + "...HEAD"]);
    vsUpstream = parseShortstat(upStat);
  }
  return {
    repo, branch: (branch || "").trim() || "(detached)",
    additions: working.additions, deletions: working.deletions,
    files: counts.files, tracked: counts.tracked, untracked: counts.untracked,
    upstream: up && !up.includes("@{u}") ? up : null,
    ahead, behind, vsUpstream,
    at: Date.now()
  };
}

// 渲染器徽标：挂在 composer footer 的分支按钮旁；无分支按钮（非 git 会话）时不显示。
export function badgeExpression(stats) {
  const payload = JSON.stringify(stats || null);
  return "window.__codexToolboxGitBadge&&window.__codexToolboxGitBadge.update(" + payload + ")";
}

export function createGitBadgePoller(options = {}) {
  const takeover = options.takeover;
  const intervalMs = Number(options.intervalMs) || 15000;
  const detect = options.detect || (async () => {
    const r = await takeover.pushExpression(DETECT_REPO_EXPRESSION, { returnByValue: true });
    if (r?.error || r?.result?.exceptionDetails) throw new Error(r?.error?.message || "evaluation-exception");
    const v = r && r.result && r.result.result && r.result.result.value;
    return typeof v === "string" ? v : null;
  });
  const statsFn = options.repoStats || repoStats;
  let timer = null, running = false, busy = false, last = null, generation = 0;
  async function tick() {
    if (!running || busy) return;
    busy = true;
    const activeGeneration = generation;
    const sessionGeneration = takeover.status?.().sessionGeneration;
    const active = () => running && generation === activeGeneration
      && takeover.status?.().sessionGeneration === sessionGeneration;
    try {
      if (sessionGeneration === null) return;
      const cwd = await detect();
      if (!active()) return;
      const stats = cwd ? await statsFn(cwd) : null;
      if (!active()) return;
      const result = await takeover.pushExpression(badgeExpression(stats));
      if (active() && !result?.error && !result?.result?.exceptionDetails) last = stats;
    } catch { /* 推送失败下一轮再来 */ }
    finally { busy = false; }
  }
  return {
    start() { if (running) return; running = true; generation += 1; tick(); timer = setInterval(tick, intervalMs); if (timer && timer.unref) timer.unref(); },
    stop() { running = false; generation += 1; if (timer) { clearInterval(timer); timer = null; } },
    status() { return { running, last }; }
  };
}
