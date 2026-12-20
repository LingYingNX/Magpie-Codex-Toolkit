<!-- FOR AI AGENTS - Human readability is a side effect, not a goal -->
<!-- Managed by agent: keep sections and order; edit content, not structure -->
<!-- Last updated: 2026-12-07 | Last verified: 2026-12-07 | Git: main 初始快照 -->
<!-- Freshness is tracked by Last verified + npm run check / npm test -->

# AGENTS.md

**Precedence:** the closest `AGENTS.md` wins. This directory is a git repository; branch `main` holds the initial snapshot.

## Commands (verified 2026-12-04)
> Source: `package.json` scripts. No CI, no TypeScript, no linter/formatter installed.
> `hosts/slash/slash-host.ps1` must keep its UTF-8 BOM — Windows PowerShell 5.1 reads a BOM-less script as ANSI and fails to parse the Chinese comments.

<!-- AGENTS-GENERATED:START commands -->
| Task | Command | ~Time |
|------|---------|-------|
| Syntax check | `npm run check` | ~1s |
| Test (single) | `node --test test/config.test.mjs` | ~1s |
| Test (all) | `npm test` | ~2s |
| Plugin page | `Invoke-WebRequest http://127.0.0.1:4399/` (PowerShell) | ~1s |
| Rebuild API shapes | `node tools/extract-api-shapes.mjs "<…>\app\resources\webview.asar" compat/api-shapes.json` | ~30s |
| Trace backend traffic | touch `~/.config/magpie/codex-toolbox-trace` → `~/.config/magpie/codex-toolbox-trace.log` | instant |
<!-- AGENTS-GENERATED:END commands -->

> Never add `tsc`, `eslint` or `prettier` here: none are installed or configured.

## Response Style
- Answer first, elaborate only if needed. No sycophantic openers.
- For yes/no or status questions, lead with the answer.
- Skip preamble. Match response length to task complexity.

## Workflow
1. **Before coding**: read this file and `README.md`; the plugin is loaded by magpie from `E:/codex目录/codex工具箱`.
2. **After each change**: `npm run check` then `npm test`; paste the output as evidence.
3. **After editing plugin code**: reload the host with `magpie plugin rm "E:/codex目录/codex工具箱"` and `magpie plugin add "E:/codex目录/codex工具箱"`. These have side effects — run them explicitly, never inside verification scripts.
4. **Before claiming done**: re-run the checks and show output.

## File Map
```
index.mjs            HTTP service: renders the switch, /api/inject, /api/state
lib/toml.mjs         line-level TOML patches + reversible managed-field restore
lib/config.mjs       state(), setInjection(), config backup, stored switch state
lib/tls-bundle.mjs   per-install self-signed leaf certificate generation
lib/unlock.js        injected into the Codex renderer; React fiber + DOM unlock
lib/takeover.mjs     CDP 9229 supervisor: attach, reattach, reload, diagnostics
lib/chatgpt-compat.mjs  HTTPS :8000 loopback virtual ChatGPT backend
lib/compat-resolver.mjs compatibility response resolver: source adapters + entitlement policy
lib/github-tools.mjs    GitHub connector tools backed by the local `gh` CLI
lib/github-mcp.mjs      stdio MCP server exposing the same `github.*` tools
lib/virtual-auth.mjs   reversible virtual ChatGPT login in auth.json
lib/launch-env.mjs     Codex++ launcher env vars (4 vars + merged NO_PROXY, saved + restored)
lib/cert.mjs           silent certutil install + registry-based uninstall
lib/hosts.mjs          supervises the skin + task-dashboard host child processes (start/stop/reconcile/watchdog)
lib/slash-host.mjs     supervises the slash-skills host; switch state = enabled/disabled/refresh marker files
lib/slash-skills.js    injected into the Codex renderer; merges local skills into the `/` command menu
lib/git-badge.mjs      branch-menu git +/− badge: local git stats pushed over the takeover CDP link
hosts/skin/            vendored skin payload + CDP host (copied from Codex-skin, self-contained)
hosts/tokenlens/       vendored TokenLens payload + host (copied from TokenLens-for-Codex)
hosts/slash/           slash-skills CDP host (ported from SkillBox; payload lives in lib/slash-skills.js)
lib/hidden-command.mjs  wscript launcher for windowless scheduled tasks
lib/ui-service.mjs     scheduled task keeping the 4399 panel alive; reads the port from package.json
lib/compat-daemon.mjs  detached HTTPS :8000 backend entry point
compat/               recordings.json, api-shapes.json, run-hidden.vbs
page/                magpie page shell; boot.js redirects to the loopback service
ui/                  Uiverse switch (inline CSS) + no-CSS SVG fallback, no JavaScript
test/                node:test fixtures for config, compat, takeover, hosts, HTTP guards
tools/               extract-api-shapes.mjs — rebuilds compat/api-shapes.json from the installed Codex client
README.md            method, scope, known limits
```

## Golden Samples (follow these patterns)
<!-- AGENTS-GENERATED:START golden-samples -->
| For | Reference | Key patterns |
|-----|-----------|--------------|
| Preserving user values | `lib/toml.mjs` `ensureTopLevel` | Insert a default only when the key is absent |
| Reversible injection | `lib/config.mjs` `setInjection` | Save original text, restore only managed fields |
| No-JS switch | `ui/index.html` + `index.mjs` | Plain `<a>` link, server renders `aria-checked` |
| Marker-file switch | `lib/slash-host.mjs` + `hosts/slash/slash-host.ps1` | Host watches `enabled`/`disabled`/`refresh` files; the panel waits for `status.json` to say `disabled` before killing it |
<!-- AGENTS-GENERATED:END golden-samples -->

## Key Decisions
- Method is the **cc-switch line-level `config.toml` patch**. The state file stores the pre-injection config text; toggle-off restores only plugin-managed keys and sections.
- The Codex++ virtual-account path is active: `chatgpt_base_url` + `requires_openai_auth=true` + virtual login with the original `OPENAI_API_KEY` retained + HTTPS :8000 recorded-response backend + four launcher env vars (`CODEX_API_BASE_URL`, `CODEX_CA_CERTIFICATE`, `NODE_EXTRA_CA_CERTS`, `CODEX_REFRESH_TOKEN_URL_OVERRIDE`). Result: ChatGPT-only sidebar entries appear and `account/read` avoids 432. A fifth key, `NO_PROXY`, is **merged not overwritten** (`mergeNoProxy`): loopback hosts `localhost,127.0.0.1,::1` are appended to whatever the user already had, case-insensitively deduped; `saveEnvBackup` backfills missing keys so an older backup still restores the original value, and `clearLaunchEnv` deletes it only when `isOurNoProxy` says the current value is purely loopback.
- **CDP auto-takeover is implemented**: Codex 26.1120.6357 listens on `127.0.0.1:9229` by default. `selectPageTarget` accepts only `app://` pages; other pages are ignored.
- Rejected **patching `app.asar`** under `C:/Program Files/WindowsApps/...`: read-write open returns `Access denied`; Store updates would overwrite it. Also rejected `NODE_OPTIONS=--require` preload. The 432 path is a local short-circuit (`electron-fetch-wrapper` logs `totalMs=19`, `fetchMs=undefined`, `bodyBytes=0`), so renderer-level `window.fetch` patches never see it.
- magpie renders plugin pages in a sandboxed iframe that blocks all CSS. The Uiverse switch (`ui/index.html`, MIT credit by arghyaBiswasDev) is inlined with `style-src 'unsafe-inline'` plus an inline SVG fallback. `page/boot.js` appends `_t=Date.now()` to defeat webview caching.
- Two scheduled tasks keep everything alive independently of magpie's on-demand page host: `codex-toolbox-compat` (HTTPS :8000 backend) and `codex-toolbox-ui` (HTTP :4399 panel), both launched through `compat/run-hidden.vbs`. TLS material is generated per install with openssl into `~/.config/magpie/`: a CA:FALSE leaf with `DNS:localhost` and `IP:127.0.0.1`; the old bundled private key and legacy root-store thumbprint are removed on first enable. The 8000 server binds only `127.0.0.1` and `::1` and drains request bodies.
- `/api/inject` rejects concurrent toggles with 409 and answers only after the chain finished, so the page shows the real end state; the enable chain waits for the compat heartbeat, writes config state last, and rolls back every side effect on failure. The disable chain runs step by step and never stops at the first failure (`runSteps`): daemon → env vars → certificate → auth.json → config → takeover. The four launcher env vars are saved to `codex-toolbox-env.json` before the first write and written back on disable; `reg add`/`reg delete` is followed by a `WM_SETTINGCHANGE` broadcast so GUI-launched Codex actually sees the change.
- `config.toml` restore compares the current value against the value that was injected, using the gateway and model recorded in the state file (not the live ones, the gateway port can drift). The pre-injection text comes from the state file; `config.toml.codex-toolbox.bak` is the fallback when the state file has no `original`.
- The fake ChatGPT backend's source order lives in `lib/compat-resolver.mjs` (compatibility response resolver): `replyForAsync` first matches exact GitHub routes (connections, PR search/reviews/diff, connector link) and only then falls back to the sync sources — token / well-known 404 / plugin catalog / hand-written routes (eligibility, beacons, tpp, accounts settings and workspace policy, `HAND_WRITTEN_SHAPES`) / exact recording / plugin template (`/ps/plugins/<id>`, `/accounts/<id>/check`) / library / conversation / `compat/api-shapes.json` (430 endpoints extracted from the installed client) / generic synthetic. `/ps/mcp` is handled separately by the HTTP entry point and is not part of the resolver. Recorded, synthetic and plugin-catalog payloads are rewritten so entitlement fields read as available, and `hidden_plugin_ids` in the statsig bootstrap is emptied — otherwise the recording hides exactly the bundled plugins the user wants.
- The library has **two different item shapes** and mixing them crashes the page: `POST /files/library` (browse) returns raw records (`id` / `file_name` / `directory_id` / `last_used_at`) because the client re-wraps them into `{node:{…}}` itself, while `GET /files/library/nodes` returns nodes (`name` / `kind:"directory"`); serving the node shape from browse throws `Cannot read properties of undefined (reading 'split')` and the page dies. It is also gated on `accounts[].features` containing `pages_document_download_button`, which the backend adds (plus `plan_type: "plus"`). `POST /ps/plugins/batch` must answer `{results:[{requested_plugin_id, plugin}]}` (the client does `.flatMap(({results}) => results)` then reads `plugin.release.interface`), and every plugin object needs a full `release.interface`.
- `tools/extract-api-shapes.mjs` rebuilds `compat/api-shapes.json` from the installed Codex client (`webview.asar`); rerun it after a Codex update. The client's own zod schemas and field reads are the source of truth for response shapes — read them there instead of guessing. Optional chaining (`x?.some(`) counts as an array usage; missing that made `/global/search` answer `source_statuses:{}` and the client threw while calling `.some` on it.
- The GitHub connector is real, not faked. `/ps/mcp` is served as a Streamable-HTTP MCP server (`initialize` returns `mcp-session-id`; notifications get a 202 with an empty body) exposing `github.*` tools whose `_meta` carries `connector_name:"GitHub"`, `connector_id`, `link_id` and `_codex_apps.contains_mcp_source:true`. The client matches the connector on all four; drop one and its `accountLinkId` becomes undefined and the Code Review page stops at 「无法加载代码审查」. `codex_apps` is a Codex-reserved name: the app-server routes it to `chatgpt_base_url` over HTTP, so a local stdio entry in `config.toml` is ignored.
- 假后端也必须给 `GET /accounts/{account_id}/settings` 一个真形状：客户端的「工作空间策略」闸门（`workspacePolicy.loadError` = 「无法加载工作空间设置 / 请重试以继续聊天」）数据源就是它，取回后直接读 `data.beta_settings["workspace_policy"]`（无可选链），查询 error 或首次取数后又 pending 都会让闸门判定 error 并挡住聊天框。落到通用兜底 `{}` 时 `beta_settings` 是 undefined，正好触发。`replyFor` 现在按后缀匹配该路径回 `beta_settings` / `permissions` / `flags` / `settings` 等容器且**不含 `workspace_policy` 键**（闸门 hidden），`/accounts/{id}/workspace_policy` 与 `/acknowledge` 回 null 策略与 null `policy_hash`。
- `GET /aip/connectors/<github connector id>/link` must answer `{"link":{…}}` — the client destructures `{link}` and returns it directly, so answering the link object itself makes the query fail with `data is undefined`. That link's `id` is the `accountLinkId` and must equal the tools' `link_id`; `auth_status` must be `ACTIVE`, `unavailable_reason` null and `connector_status` not `DISABLED_BY_ADMIN`. The sidebar reads `POST /wham/github/operations/searches` (batched: an array, one element per search, each with `pages[].items[]`), not `gh-pr-search`; `review-metadata` answers `{"data":{"p0":…}}` keyed by request order; `summaries` answers an array whose elements must satisfy the `gh-pr-summary` zod — one missing field and the PR row shows 「PR 状态不可用」.
- GitHub calls must be async. The backend is single-threaded; a synchronous `gh` call blocks the HTTPS server, and a few concurrent searches make the renderer's own requests time out and the whole page crash with 「ChatGPT 遇到了问题」. `gh` bypasses the local proxy by default (`NO_PROXY=*`) because the proxy's TLS handshake to `api.github.com` times out intermittently; `CODEX_TOOLBOX_GH_PROXY` overrides that.
- `traceRequest(method, requestPath, …)` must not name its path parameter `path` — it shadows the `node:path` import, `path.join` throws inside the `try`, the catch swallows it, and the trace switch never turns on. Enable tracing with an empty file at `~/.config/magpie/codex-toolbox-trace` (or `CODEX_TOOLBOX_TRACE=1`); bodies land in `codex-toolbox-trace.log`.
- Bundled Codex plugins must be installed locally with `codex.exe plugin add <name>@openai-bundled` — a marketplace listing is not enough; the app-server only reads `~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/`. `code-review` is in no marketplace, so it is authored by hand (`.codex-plugin/plugin.json` + `skills/<name>/SKILL.md`) and registered in the manifest. After every toggle the takeover sends `Page.reload` over CDP; concurrent external CDP clients can wedge the DevTools backend, so the plugin uses one connection.
- The `agent-rules` skill does not fit this repo: `detect-project.sh` classifies it as TypeScript (it is ESM `.mjs`), so `generate-agents.sh --update` overwrites the Commands table with `npx tsc/eslint/prettier` — directly under the line saying none of those are installed — and it drops the repo-specific Heuristics row about the `auth.json` byte-level regression. It also replaces the `CLAUDE.md` / `GEMINI.md` symlinks with plain copies on Windows. Keep the Commands and Heuristics tables hand-maintained, and `git restore CLAUDE.md GEMINI.md` after running the generator.
- The panel never shows bare JSON: `/api/inject`, `/api/host/skin`, `/api/host/dashboard` answer a rendered page when the request looks like a browser navigation (`wantsHtml`: `text/html` or `*/*` or no `Accept`), including the busy and bad-token paths, so a 409 during teardown can no longer paint `{"error":"busy"}` into the page. Clients sending `Accept: application/json` still get JSON.
- `stopDaemon` must handle the magpie-managed daemon: magpie runs `magpie-bun.exe "…/lib/compat-daemon.mjs"` itself, so `schtasks /End|/Delete` are empty successes and the port stays held. It kills the port owner only when its command line contains `compat-daemon.mjs`, then re-reads the owner: a **new** pid means magpie respawned it (not a failure), the **same** pid means the stop really failed. A missing task is not an error.
- `configInjected` keys on our own `chatgpt_base_url` (`https://localhost:8000/backend-api/`), because `model_provider`/`openai_base_url` are also written by magpie's own login — keying on those reported `injected:true` after a clean toggle-off.
- **分支菜单 git 增减徽标（2026-12-07，lib/git-badge.mjs + unlock.js v2）**：客户端原生分支菜单不显示 +/− 行数，插件在面板进程异步算 `git diff --shortstat HEAD`/`status --porcelain`，经 `takeover.pushExpression`（复用单 CDP 连接，不另开 socket——并发外部客户端会楔住 DevTools 后端）每 5s 推给渲染器徽标；只在有分支按钮的 git 会话显示，且分支菜单打开时把同一行 +/− 插进菜单内选中分支项下面（`role="menu"` 含「本地分支」才命中，tick 1s 补挂）。检测仓库优先「可见 composer」fiber 的 `gitRootForStartingState`/`worktreeEnvironmentWorkspaceRoot`——隐藏预热 composer 的 fiber 指向别的会话，必须按 `getBoundingClientRect().width>0` 挑可见种子；回落分支按钮 fiber cwd，再回落 Query 缓存 git metadata。unlock 升到 v3。教训：① 嵌套模板字面量里写渲染器表达式会被外层插值吃掉 `${}`，用字符串数组 join；② unlock.js 旧实例在内存时新源码走 resume 早退、徽标 API 装不上，必须加 VERSION 接管（同 skin.js）；③ 测试里 `return promise` 配同步 `finally` 清理会在 promise 完成前删掉临时仓库，清理要进 `.finally()`。
- **皮肤对 composer 的口径（2026-12-07，hosts/skin/skin.js v0.2.6，本地改动已偏离上游 Codex-skin）**：只去输入框**外面**的衬底，卡片本体不动。卡片保留客户端原生 fill/blur/22px 圆角（仅去 1px 内发光亮边）；清掉的是 `footer-` 容器的 `::before` 渐变与 `::after` 实色块（`--color-surface` #354552），它们会从卡片外围和下半截透出一整块灰蓝板。两次失败尝试的教训：把 95% 半透明 fill 压回实色只有 3 个色阶差（#4C5965→#4F5C68，肉眼无变化）；把卡片 fill 清成 transparent 则动了用户没让动的卡片内部。验收必须做像素级对比（卡片内均差 15.8/765、外围 102.5/765），不能只看截图。证据：`qa/skin-composer-2026-12-06/`。
- **hosts 是内置副本，不与同级仓库共用代码**：`hosts/skin`、`hosts/tokenlens` 是 Codex-skin / TokenLens-for-Codex 的运行时文件副本，`lib/hosts.mjs` 默认从这里拉起（`SKIN_DIR` / `TOKENLENS_DIR` 可覆盖）。副本里的 `skin-host.ps1` 发现 `$here` 不是皮肤仓库就拒绝 git 自更新——否则「检查更新」会把本插件仓库 ff 合并。上游改了要手动再拷一份；`hosts/**` 的 log/pid 已 gitignore。
- **注入提速（2026-12-05 实测，CDP 9229）**：开 ~7.6s→~0.7~1.0s、关 ~15.5s→~1.0s。三个耗时点：`lib/launch-env.mjs` 的 `broadcastEnvironmentChange` 由同步 `Add-Type + SendMessageTimeout`（3~5s）改成后台分离进程不阻塞；`lib/chatgpt-compat.mjs` 的 `portOwner` 由 PowerShell `Get-NetTCPConnection+Get-CimInstance`（单次 3.2s）改成 `netstat -ano`(~30ms)+`tasklist`(~100ms)，`stopDaemon` 不再先干等 5s 再等 5s（发现 8000 是本插件 `compat-daemon` 立刻结束，新 pid 视为 magpie 重拉=成功）；`lib/cert.mjs` 的 `revokeCertificate` 关闭只撤销信任+清 marker、保留密钥/证书文件，重开复用省掉 openssl 重生成。`applyInjection` 现在按步计时并写 `~/.config/magpie/codex-toolbox-timing.log`，同时经 `/api/state.lastTimings` 暴露。
- **侧栏「项目行」按钮重叠是客户端布局缺陷，不是本插件样式**：项目行动作条 `width: var(--sidebar-row-menu-width,0px)` 折叠到 0 时，里面两个 20px 按钮（`…` 项目操作 + `新聊天`）只隔 6px gap，盒子落在同一 x、重叠 14px（实测 x=332/338，每行如此；关掉皮肤/任务仪表盘、`unlock` 停止后仍复现）。规避补丁：`lib/unlock.js` 注入 `#codex-toolbox-sidebar-fix` 样式 `[data-app-action-sidebar-project-row]{--sidebar-row-menu-width:max-content !important}`，折叠态按内容宽排布、两按钮永不重叠，opacity 显隐语义不变（实测 14px→0px）。因 `installSidebarFix` 在 `tick()` 里调用（文档加载早期 `head` 未就绪时重试），只在整页新文档里生效。**注意该宽度补丁的副作用**：项目行带 `content-visibility:auto`，若宽度补丁在首帧之后才落（`takeover` 对已渲染当前文档直接 `Runtime.evaluate` 就是这种情况），会「只重排不重绘」留下文字双重绘制残影——静止时像叠字、鼠标一移上去 hover 重绘就消失、截图工具每次都重绘所以截不到；只有项目行中招（补丁只命中 `[data-app-action-sidebar-project-row]`）。已在 `#codex-toolbox-sidebar-fix` 里补 `content-visibility:visible !important; contain-intrinsic-block-size:auto !important;` 并注入时强制重绘一次修掉。生效需重启 Codex 让 `takeover` 重新 attach 读到新 `unlock.js`。
- **`unlockDom` 不得点亮「被状态隐藏」的控件**：旧实现对所有 `pointer-events:none` 的按钮强设 `opacity:1`（并标 `data-codex-unlocked`），而客户端正是用「`pointer-events:none` + `opacity:0`」按状态隐藏控件——输入框里那颗 `ClearableSelectorTriggerClearButton`（`aria-label="不在项目中工作"`，× 清除）只在 hover 出现。强设后它被点亮，与同一位置的文件夹图标重叠（实测 × 图标 x≈499、项目文件夹图标 x≈502），就是「选好项目后文件夹图标和叉掉按钮叠在一起」。现加 `hiddenByState(node)`：自/祖级只要有一层 `display:none` / `visibility:hidden` / `opacity:0` 就跳过，只解锁真正可见但被挡住的控件。禁用属性（`disabled` / `aria-disabled`）解除逻辑不变（实测 `unblocked` 仍 44、`data-codex-unlocked` 从 39 → 0，即不再有隐藏控件被点亮）。
- **面板必须活在独立进程；插件宿主里不能 bind 端口、也不能做同步慢活**：让 `server()` 去 bind 4399 会让 magpie 的插件宿主每 5~8 秒重启一次（端口来回易主、面板 pid 每 5 秒换一个）。另外宿主用 stdin/stdout 跟 magpie 走 JSON-RPC，`server()` 里任何同步子进程（PowerShell 可达 8 s）或长等待都会让 magpie 判宿主无响应。现约定：`server()` 立刻 `return {}`，`setTimeout(0)` 里再跑 `ensureUiService()`；`lib/ui-service.mjs` 全部改用异步 `execFile`。`ensureUiService()` 先看端口、活着直接复用，真动手时 15 秒只允许一次（否则宿主每次重启都把健康面板杀掉重建）。`qa/` 校准：本机装了几十个插件，其中一个每次启动都报「系统找不到指定的文件」，宿主本身就在抖，排查「端口易主」时**必须先量卸载态的基线**，不要把环境抖动算到本插件头上。
- **卸载后不留僵尸**：magpie 卸载插件不会通知进程，所以面板进程（`node index.mjs` 直启的那个）每 10 s 读一次 `~/.config/magpie/plugins.json`，条目没了就 `schtasks /Delete` + `server.close()` + `process.exit(0)`（`index.mjs` 的 `pluginStillInstalled` / `watchUninstall`）。实测 `rm` 后第 6 秒释放端口、任务删除、零残留。清理旧副本时按命令行匹配 `codex-toolbox|codex工具箱|page-codex-toolbox` + `index.mjs`，但**必须排除 `plugin-host`**（magpie 宿主命令行里也带本插件 index.mjs，误杀会让两个宿主互相 evict）。
- **`daemonStatus().running` 必须是「心跳 && 端口」**：只看心跳文件会出现「进程已死、心跳还有 20 秒有效期」被判成 running，注入链 `daemon` 步 0.4 ms 无报错但 8000 无人监听。`ensureDaemon()` 现在要求 `daemonListening()`（端口占用者得是本插件的 compat-daemon），只有心跳时删心跳重新拉起；`/api/state.compat` 同时暴露 `listening`。
- **`patchCodexConfig` 与 `MANAGED_*` 是同一张表**：以前「写什么」和「还原时判断这个值是不是我们写的」分两处各写一遍，改一处漏一处会让注入键永久留在用户配置里。现在 `patchCodexConfig` 遍历 `MANAGED_TOP_LEVEL`/`MANAGED_SECTION_KEYS`（`ensure:true` 表示不覆盖用户已有值），还原也用同一张表；内联表比对走 `normalizeValue()`（拆「键=值」排序、折叠空白），因为 Codex 改设置时会重写整个 config.toml、把内联表重排，按原文逐字符比会认不出来。
- **关注入不允许丢用户环境变量原值**：`clearLaunchEnv()` 现在收集 `reg` 失败项，只有全部还原成功才删 `codex-toolbox-env.json`；失败就抛错并保留备份（组策略下 `reg add` 失败很常见，旧写法会连带删备份，用户原值再也找不回）。
- **开关是 GET 链接（面板无 JS），跨站靠 `Sec-Fetch-Site` + token 挡**：`isSameOrigin` 对「没有 Origin」放行，`<img src="…/api/inject?token=…">` 这类请求不带 Origin；handler 对 `sec-fetch-site: cross-site` 且 **无有效 token** 的 `/api/*` 回 403。注意闸不能打在页面导航上：magpie 每次会话 GUI 端口随机，`boot.js` 跳到 4399、以及用户点面板里的 `<a>` 开关经 magpie 转发后都会被判 cross-site，早先「所有路径直接 403」把面板页本身挡成了裸 JSON（2026-12-07 修），后来「只挡 /api/* 不看 token」又把用户点开关挡成 `{"error":"cross-site"}`（2026-12-08 修）。现在 `blocksCrossSite(fetchSite, pathname, authorized)` 对带面板 token 的导航放行，授权仍由 `tokenMatches` 负责。
- **`qa/` 只留文档引用的证据**：`ACCEPTANCE-MATRIX.md`、两份 `REPORT.md` 与三张 `evi-*.png` 保留，其余 109 个一次性 probe/`find-*.py`/抓取日志已删（115 个 501 KB → 6 个 67 KB），`qa/**/logs/` 进 `.gitignore`（日志里有本机绝对路径与会话 id）。
- **不重复刷新**：`takeover.reload()` 加去重+并发闸（1.2s 内重复只算一次），避免同一次操作连刷两下；`addScriptToEvaluateOnNewDocument` 是**会话级**的——掉线重连 / stop→start 都是新会话，旧注册失效，所以每次 attach 都要重新注册（同会话内 tick 不重复 attach，不会叠加），否则整页加载拿不到解锁脚本。开启/关闭各只刷新一次（关闭那次用于清掉解锁脚本对 DOM 的改动）。实测点输入框并输入文字不触发 reload、不触发 re-attach（`reloadCount`/`attachCount` 不变，`performance.timeOrigin`/sessionStorage 加载计数不变），故焦点/输入上的重复刷新不在 `unlock.js`/`takeover.mjs`。
- **2026-12-08 全仓审计修复**：守护进程心跳写自身 PID，端口 PID 与心跳一致才认作自家 daemon，避免 stopDaemon 误杀任意 node.exe；命令行 CIM（~2s）只作旧心跳兜底，热路径 netstat + PID 比对让 /api/state 保持 ~70ms；github.* 工具全部改 ghAsync，HTTP MCP 的 tools/call 走 mcpReplyAsync，不再用 execFileSync 堵死单线程后端；POST body 先收 Buffer 再一次 UTF-8 解码，超 1 MB 回 413；证书轮换撤销过期旧指纹；面板重启只重新 attach、不再重写 config 或 Page.reload；github.download_user_content 与 github.fetch 一样只接受 api.github.com；git 徽标间隔 15s、unlock 全 fiber 遍历改为首轮和每三轮一次；三份原子写助手合并为 lib/atomic.mjs，CLAUDE.md / GEMINI.md 恢复符号链接。
- **斜杠技能（2026-12-20，移植自 SkillBox `skills快捷调用`）**：`lib/slash-skills.js` 包装 `Array.prototype.filter`，在客户端过滤 `/` 命令列表时把 React Query 缓存里 `skills/list` 的技能项并进去（`triggers:["/"]`、`onSelect` 调 `composerController.insertSkillMentionAtSelection`）；`$` 触发不受影响。开关由 `lib/slash-host.mjs` + `hosts/slash/slash-host.ps1` 实现，状态用 `~/.config/magpie/codex-toolbox-slash/` 下的 `enabled` / `disabled` / `refresh` 标记文件表达，宿主自己读并写 `status.json`；面板关闭时等 `status.json` 变成 `disabled`（宿主已 `uninstall` 并把 `Array.prototype.filter` 还原）再收尸，否则包装会留到下次整页加载。**两条必须记住**：① `slash-host.ps1` 必须带 UTF-8 BOM，Windows PowerShell 5.1 按 ANSI 读无 BOM 文件会把中文注释解析失败（实测 `Unexpected token '}'`）；② 载荷 KEY 改成 `__codexToolboxSlash`，与 SkillBox 仍在跑的 `__codexSlashSkills` 共存，两边都按 `id` 去重不会出重复项（实测同页两个载荷并存，154 项）。CDP 前提与皮肤/仪表盘相同（`BUILD_FLAVOR=dev` + `CODEX_ELECTRON_CHROMIUM_SWITCHES` 开 9229）；Codex 升级后若 `skills/list` 查询键或 `insertSkillMentionAtSelection` 改名，菜单项会静默消失（宿主日志只有 injected/refreshed）。
- Remaining: turning the switch off only takes effect after Codex restarts; the extracted shape catalog is heuristic for the long tail (use the request log); Ctrl+, opens Settings only on some attempts; 健康 has no data source (entry hidden via eligibility); 地图 needs the host-injected Mapbox token `__OAI_MAPBOX_PUBLIC_ACCESS_TOKEN__`; the scheduled-page suggestion card no longer errors but cannot start a task (that path needs the ChatGPT web-session `/backend-api/conversation`, which magpie does not serve); an empty Code Review group still draws one 「无法加载 Pull Request」 row that no backend shape changes.
- Code Review detail needed three more shapes, all verified on 2026-12-05: `/wham/github/operations/account` must return `account.hostId` (missing it, the client parses `environment-git:hosted:` on `undefined` and the 更改 tab dies with `TypeError: … reading 'startsWith'`); `gh-pr-diff` must return `{status, canonical, headRevision, unifiedDiff}`; `initial-detail`'s `metadata` must be the `gh-pr-metadata` shape, its `summary` needs `baseRevision`, and `gh-pr-mergeability` must answer `{status, baseRevision, headRevision, canMerge, mergeBlocker, …}`. `/public-api/gizmos/*` must answer `{cuts:[], workspace_filtered:false, list:{items:[],cursor:null}}` (a bare `{}` crashes the GPT page on `cuts.filter`), and `/backend-api/tpp/models/` must answer `{options:[…]}` (a bare `{}` makes the suggestion card show 「无法启动此推荐任务」). Evidence: `qa/acceptance-2026-12-05/REPORT.md`.

## Heuristics (quick decisions)
<!-- AGENTS-GENERATED:START heuristics -->
| When | Do |
|------|-----|
| Adding tests | Create in `test/`, use `node:test` fixtures with isolated `MAGPIE_CONFIG_DIR` / `CODEX_HOME` |
| Changing config behavior | Assert `auth.json` bytes are unchanged in the regression test |
| Adding dependency | Ask first — the plugin has zero runtime dependencies |
| Unsure about pattern | Check Golden Samples above |
<!-- AGENTS-GENERATED:END heuristics -->

## Repository Settings
<!-- AGENTS-GENERATED:START repo-settings -->
| Setting | Value |
|---------|-------|
| Package | `magpie-codex-toolbox` (ESM, Node >=22) |
| magpie page | `codex工具箱`, service port 4399 (read from `magpie.options.port` in package.json) |
| Switch | four switches (注入 / 皮肤 / 任务仪表盘 / Codex 斜杠技能) as `<a>` links + note lines; no page JavaScript |
| State | `~/.config/magpie/codex-toolbox-state.json` |
| Slash state | `~/.config/magpie/codex-toolbox-slash/` (`enabled` / `disabled` / `refresh` markers, `status.json`, `slash-host.log`) |
| Library | `~/.config/magpie/codex-toolbox-library.json` (folders created in the Codex library) |
| TLS bundle | `~/.config/magpie/codex-toolbox-tls.json` |
| Backups | `~/.codex/config.toml.codex-toolbox.bak`, `~/.codex/auth.json.codex-toolbox-virtual.bak`, `~/.config/magpie/codex-toolbox-env.json` |
<!-- AGENTS-GENERATED:END repo-settings -->

## Boundaries

### Always Do
- Show test output as evidence before claiming work is complete.
- Keep `auth.json` untouched outside `lib/virtual-auth.mjs`; that path backs up and restores byte-for-byte on toggle-off.
- Preserve existing user values in `config.toml`; use `ensureTopLevel`, never `setTopLevel`, for user-editable keys.
- Record behavior changes in `README.md` ("做法 / 开 / 关") in the same edit.
- Generate TLS material in the user profile; keep generated private keys out of the repository.

### Ask First
- Adding runtime dependencies
- Restarting or killing Codex / magpie processes
- Any change under `C:/Program Files/WindowsApps/`
- Adding UI controls beyond the four existing switches (注入 / 皮肤 / 任务仪表盘 / Codex 斜杠技能)

### Never Do
- Write `auth.json` outside the Codex++ virtual-account path in `lib/virtual-auth.mjs`: that path must copy `auth.json` to `auth.json.codex-toolbox-virtual.bak` before the first write, keep the original `OPENAI_API_KEY`, and restore byte-for-byte when the switch turns off. Never forge tokens for any other purpose.
- Overwrite a user's `approval_policy`, `sandbox_mode`, `web_search`, `model_verbosity`, `model_reasoning_summary` or `model_reasoning_effort`.
- Restore `config.toml` from the backup file while the state file still holds an `original` — the backup is the fallback of last resort only. Either way remove only magpie-managed fields, never whole sections.
- Add page JavaScript, extra controls, or use the design workbench for this plugin.
- Commit secrets, credentials, generated TLS private keys, or static localhost certificates.
- Modify vendor/, node_modules/, or generated files.

## Contributing (for AI agents)
- **Comprehension**: understand why a change is needed before editing; the diagnosis history is in `README.md`. **Context**: state trade-offs and verified evidence, not intentions. **Continuity**: update `README.md` and `test/` together with behavior changes.

## Scoped AGENTS.md (MUST read when working in these directories)
<!-- AGENTS-GENERATED:START scope-index -->
- (No scoped AGENTS.md files yet)
<!-- AGENTS-GENERATED:END scope-index -->

## When instructions conflict
The nearest `AGENTS.md` wins. Explicit user prompts override files.
