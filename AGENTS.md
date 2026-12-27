<!-- FOR AI AGENTS - Human readability is a side effect, not a goal -->
<!-- Managed by agent: keep sections and order; edit content, not structure -->
<!-- Last updated: 2026-12-27 | Last verified: 2026-12-27 | Git: main -->
<!-- Freshness is tracked by Last verified + npm run check / npm test -->
> 诊断 Codex 斜杠菜单技能重复或来源时，运行 `node tools/inspect-codex-skills.mjs [技能名]`（只读连 CDP 9229，列出全部路径来源与 __codex* 注入脚本，退出码非 0 表示有同名启用技能重复）；它会触发 skills 查询重新拉取，若本地技能缓存未刷新，需在窗口里对 `l.b(conn, hostId, cwds, {forceReload:true})` 强制刷新。

# AGENTS.md

**Precedence:** the closest `AGENTS.md` wins. This directory is a git repository; branch `main` is the primary branch.

## Commands (verified 2026-12-25)
> Source: `package.json` scripts. JavaScript ESM (.mjs/.js), Node >=22, npm, native `node:test`, no runtime dependencies, no framework or CI. Windows host scripts use PowerShell and VBScript. The HTML/CSS panel is served by the Node HTTP service.
> `hosts/slash/slash-host.ps1` must keep its UTF-8 BOM — Windows PowerShell 5.1 reads a BOM-less script as ANSI and fails to parse the Chinese comments.

<!-- AGENTS-GENERATED:START commands -->
| Task | Command | ~Time |
|------|---------|-------|
| Syntax check | `npm run check` | ~3s |
| Test (single) | `node --test test/config.test.mjs` | ~1s |
| Test (all) | `npm test` | ~3-4s |
| Dashboard regression | `node --test test/tokenlens-speed-regression.test.mjs` | <1s |
| Plugin page | `Invoke-WebRequest http://127.0.0.1:4399/` (PowerShell) | ~1s |
| Rebuild API shapes | `node tools/extract-api-shapes.mjs "<…>\app\resources\webview.asar" compat/api-shapes.json` | ~30s |
| Trace backend traffic | touch `~/.config/magpie/codex-toolbox-trace` (output in `~/.config/magpie/codex-toolbox-trace.log`) | instant |
<!-- AGENTS-GENERATED:END commands -->

> No TypeScript compiler, linter or formatter is configured. Use the verified commands below for this JavaScript project.
> `npm run check` + `npm test` are enforced by a tracked `.githooks/pre-commit`; enable once per clone: `git config core.hooksPath .githooks`.

## Workflow
1. **Before coding**: read this file, `GLOSSARY.md` and `README.md`; the plugin is loaded by magpie from `E:/codex目录/codex工具箱`.
2. **After each change**: `npm run check` then `npm test`; paste the output as evidence.
3. **After editing plugin code**: reload the host with `magpie plugin rm "E:\codex目录\codex工具箱"` then `magpie plugin add "E:\codex目录\codex工具箱"` and `magpie plugin on "E:\codex目录\codex工具箱"`. For dashboard-only changes, its existing panel switch can restart the dashboard host. These have side effects — run them explicitly, never inside verification scripts.
4. **Before claiming done**: re-run the checks and show output.

## File Map
```
index.mjs            HTTP panel service; routes four switches through panel-switches
lib/panel-switches.mjs    desired-state dispatch, mutual exclusion, operation feedback and recovery
lib/injection-lifecycle.mjs  injection enable/disable, persistent operation phase, recovery and compensation
lib/daemon-lifecycle.mjs     daemon ownership, heartbeat, port checks and task lifecycle
lib/host-supervisor.mjs      child process ownership, orphan cleanup, exit events and retry backoff
lib/toml.mjs         line-level TOML patches + reversible managed-field restore
lib/config.mjs       state(), setInjection(), config backup, stored switch state
lib/tls-bundle.mjs   per-install self-signed leaf certificate generation
lib/unlock.js        injected into the Codex renderer; React fiber + DOM unlock
lib/takeover.mjs     CDP 9229 supervisor: attach, reattach, reload, diagnostics
lib/chatgpt-compat.mjs  HTTPS :8000 loopback virtual ChatGPT backend; daemon helpers in daemon-lifecycle.mjs
lib/compat-resolver.mjs compatibility response resolver: source adapters + entitlement policy
lib/github-tools.mjs    GitHub connector tools backed by the local `gh` CLI
lib/github-mcp.mjs      stdio MCP server exposing the same `github.*` tools
lib/virtual-auth.mjs   reversible virtual ChatGPT login in auth.json
lib/launch-env.mjs     Codex++ launcher env vars (4 vars + merged NO_PROXY, saved + restored)
lib/cert.mjs           silent certutil install + registry-based uninstall
lib/hosts.mjs          supervises skin, task-dashboard and dynamic-wallpaper host child processes (start/stop/reconcile/watchdog)
lib/slash-host.mjs     supervises the slash-skills host; switch state = enabled/disabled/refresh marker files
lib/slash-skills.js    injected into the Codex renderer; merges local skills into the `/` command menu
lib/git-badge.mjs      branch-menu git +/− badge: local git stats pushed over the takeover CDP link
hosts/skin/            skin.js v0.2.9 renders merged static wallpaper card; skin-host.ps1 injects it via CDP
hosts/skin/dynamic-wallpaper.js  merged wallpaper renderer (5 static slots above divider, dynamic gallery below, shared sliders with per-wallpaper params)
hosts/dynamic-wallpaper/  dynamic-wallpaper host (CDP Fetch range streaming, sandboxed web wallpaper) + catalog.mjs / media-range.mjs / web-bundle.mjs
hosts/tokenlens/tokenlens.js  renderer sampling, speed calculation and dashboard placement
hosts/tokenlens/standalone/tokenlens-host.mjs  CDP injection, host readiness and history RPC
hosts/tokenlens/standalone/rollout-history.mjs    per-thread usage, context, tool and output timing records
hosts/tokenlens/standalone/tokenlens-host-adapter.js  session-scoped renderer bridge
hosts/slash/           slash-skills CDP host (ported from SkillBox; payload lives in lib/slash-skills.js)
lib/hidden-command.mjs  wscript launcher for windowless scheduled tasks
lib/ui-service.mjs     scheduled task keeping the 4399 panel alive; reads the port from package.json
lib/compat-daemon.mjs  detached HTTPS :8000 backend entry point
compat/               recordings.json, api-shapes.json, run-hidden.vbs
page/                magpie page shell; boot.js redirects to the loopback service
ui/                  Uiverse switch (inline CSS) + no-CSS SVG fallback, no JavaScript
test/                node:test fixtures for config, compat, takeover, hosts, HTTP guards
tools/               check-syntax.mjs (npm run check 的 glob 语法检查), stamp-injected-versions.mjs (注入渲染器内容哈希基线), inspect-codex-skills.mjs (斜杠技能来源诊断), extract-api-shapes.mjs (重建 compat/api-shapes.json)
qa/                  manual acceptance reports and screenshots
GLOSSARY.md          lifecycle and compatibility terminology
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
- Detailed architecture decisions and gotchas live in [`docs/key-decisions.md`](docs/key-decisions.md) — read it before changing the injection lifecycle, compat resolver, TokenLens, skin, slash hosts, or panel switches. The canonical lifecycle contract is `README.md` (架构生命周期).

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
| Injection journal | `~/.config/magpie/codex-toolbox-injection-operation.json` |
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
- **Changelog:** No standalone CHANGELOG.md exists. Record behavior changes in the corresponding README.md section in the same PR. Use Markdown headings and lists.
- **Comprehension**: understand why a change is needed before editing; the diagnosis history is in `README.md`. **Context**: state trade-offs and verified evidence, not intentions. **Continuity**: update `README.md` and `test/` together with behavior changes.

## Scoped AGENTS.md (MUST read when working in these directories)
<!-- AGENTS-GENERATED:START scope-index -->
- (No scoped AGENTS.md files yet)
<!-- AGENTS-GENERATED:END scope-index -->

## When instructions conflict
The nearest `AGENTS.md` wins. Explicit user prompts override files.

