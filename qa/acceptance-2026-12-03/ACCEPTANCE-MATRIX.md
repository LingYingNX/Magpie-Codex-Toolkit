# Codex 26.1123 桌面端验收矩阵

- 采样时间：2026-12-03 19:36（Asia/Shanghai）
- 验收对象：`OpenAI.Codex_26.1123.12889.0_x64__2p2nqsd0c76g0`（桌面进程 `ChatGPT.exe`，Codex CLI `0.173.0-alpha.4.1`）
- 验收方式：本机 9229 CDP、Codex CLI、`~/.codex/logs_2.sqlite`、兼容后端日志、UI 实际点击与截图
- 边界：未终止/重启 Codex 进程（会中断当前桌面会话）；“重载”均指 CDP `Page.reload` 触发的 renderer 重载，不是 app-server 重启。
- 结论：**NEEDS WORK（不具备生产验收条件）**。8 个功能区域中，设置页可用；模型选择在重载 renderer 后可用，但首次打开状态不可用；其余 6 个区域存在阻断级或明显功能失败。
- 约束：本轮只做验收与取证，未修改产品代码；新增文件仅在 `qa/acceptance-2026-12-03/` 下。

## 0. 总览

| 区域 | 结论 | 一句话说明 |
|---|---|---|
| 模型选择 | **FAIL（首开）/ PASS（重载后）** | 首开为旧的 GPT-6.2 目录，消息卡在“正在重新连接”；重载后出现 magpie 模型并成功回复 `OK` |
| ChatGPT 侧栏 | **FAIL** | 导航与新聊天正常；全局搜索输入关键词会导致整个 renderer 进入错误页 |
| 插件 | **FAIL** | 列表可打开；搜索、详情、远程插件包同步均失败 |
| 资料库 | **FAIL** | 打开页面即崩溃为“ChatGPT 遇到了问题”，错误为 `toSorted` 读取 undefined |
| 代码审查 | **FAIL（部分通过）** | PR 列表/详情可看；`待我审查` 与一条 `我创建的` 记录显示“无法加载 Pull Request” |
| 设置 | **PASS** | 账户/配置页可打开；详细程度写回后仍可操作，已还原为“低” |
| MCP | **FAIL** | 本地 3 个 stdio 服务可握手上工具；`codex_apps` 远程 MCP 每 ~2 秒握手失败并重连 |
| 健康页 | **FAIL** | 页面显示“目前无法连接‘健康’”，同时列出多条伪造的“已同步”数据源 |

## 1. 环境与基线

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| ENV-01 | 版本基线 | `Get-AppxPackage OpenAI.Codex`；读 `package.json` | 明确桌面端与插件版本 | 桌面 `26.1123.12889.0`；资源包 `26.1123.92249`；插件 `0.8.0`；README 仍写 26.1120 目标 | PASS（记录风险） | `logs/baseline.json` |
| ENV-02 | 9229 CDP 接管 | `node qa/acceptance-2026-12-03/cdp.mjs targets` | 出现 `app://-/index.html` page target；takeover connected | 出现 `app://-/index.html`；`takeover.connected=true`，`unblocked=397`，`runs=2035` | PASS | `logs/baseline.json`、`evidence/27-after-reload-loaded.png` |
| ENV-03 | 插件状态一致性 | `Invoke-WebRequest http://127.0.0.1:4399/api/state?token=...`；读 `~/.codex/config.toml` | `enabled=true` 时 `injected=true`、`configOk=true`，且存在 `model_provider`/`model_catalog_json` | `enabled=true` 但 `injected=false`、`configOk=false`；`config.toml` 只有 `model="group/dp"`，缺 `model_provider` 与 `model_catalog_json` | **FAIL（P0）** | `logs/baseline.json` |
| ENV-04 | 兼容服务/面板常驻 | `Get-NetTCPConnection -State Listen` | 8000/4399/9229 均在监听 | 8000（127.0.0.1/::1）、4399、9229 均监听 | PASS | `logs/baseline.json` |
| ENV-05 | 首次进入应用 | 直接读取当前 window | 主区正常加载 | 首次采样为 `ChatGPT 遇到了问题 / 出了点问题。请重试以继续`；点“重试”不恢复，点“前往首页”可恢复 | **FAIL（P1）** | `evidence/00-baseline-error.png` |

## 2. 模型选择

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| MOD-01 | 打开模型选择器 | 首页点击底栏模型名 | 弹出模型菜单 | 菜单正常弹出 | PASS | `evidence/14-model-picker.png` |
| MOD-02 | 模型目录正确性 | 查看菜单；重载 renderer 后再看 | 显示 magpie 目录：`DP合集`、`DeepSeek-V4.1-Flash`、`Hy4`、`GPT-6.2 Sol · 喜洋洋`、`Gemini 4 Hydrogen` 等 | 首开菜单显示旧 GPT-6.x 列表；`Page.reload` 后显示 6 个 magpie 模型 | PASS（重载后）/ FAIL（首开） | `evidence/14-model-picker.png`、`evidence/28-model-picker-after-reload.png` |
| MOD-03 | 切换模型 | 重载后点模型菜单，选 `DeepSeek-V4.1-Flash · WorkBuddy`，再选回 `DP合集` | 底栏模型名同步变化 | 成功切换并恢复；无报错 | PASS（重载后） | `evidence/30-model-switch-attempt.png` |
| MOD-04A | 首开发送消息 | 新聊天输入“回复 OK”并回车 | 返回模型回复 | 卡在“正在重新连接 / 正在思考”，重试计数 0–9/5；35 秒仍未完成 | **FAIL（P0）** | `evidence/23-send-message-result.png`、`evidence/24-send-message-after-35s.png` |
| MOD-04B | 重载后发送消息 | `Page.reload` 后新聊天输入“回复 OK”并回车 | 正常回复 | 约 20 秒内返回 `ChatGPT 说：OK`；`usage.jsonl` 记录 `group/dp` 200 | PASS（重载后） | `evidence/29-send-after-reload.png`、`logs/codex-errors-targeted.txt` |
| MOD-05 | 选择器权限提示 | 打开模型菜单读辅助文本 | 不出现误导性的“已锁定”提示 | 菜单仍显示“选择模型 已锁定，打开访问权限选项 / 已达到使用限额”，但实际可切换 | **WARN（P2）** | `evidence/28-model-picker-after-reload.png` |

根因证据：`codex doctor` 的 `Configuration` 显示 `model group/dp · openai`（默认 provider 仍是 `openai`）；首开模型为 `gpt-6.2-sol`，请求落到 `http://127.0.0.1:3425/backend-api/codex/responses` 后 502/401，日志见 `logs/codex-errors-targeted.txt`。重载后 `usage.jsonl` 显示 `2026-12-03 19:29:06 codex group/dp deepseek-v4.1-flash-1017 200 /backend-api...`。首开失败同时符合 README 已记录的“开启后 Codex 不重启仍用旧 app-server 配置”限制；问题在于面板只显示 `enabled=true`，没有提示必须重启，也没有 `configOk=false` 的显式告警。

## 3. ChatGPT 侧栏

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| SIDE-01 | 侧栏入口完整性 | 首页读取左侧图标区 | 首页/图像/定时任务/资料库/插件/探索/代码审查/项目/健康/地图存在 | 10 个入口全部存在；资料库在重载后也存在 | PASS | `evidence/02-home.png`、`evidence/27-after-reload-loaded.png` |
| SIDE-02 | 新建聊天 | 点击“新聊天” | 打开空白会话 | 打开空白会话，出现“你想让我们在 琐碎任务 中构建什么？” | PASS | `evidence/22-new-chat.png` |
| SIDE-03 | 全局搜索打开 | 点击顶部搜索按钮 | 打开命令菜单 | 打开“搜索聊天、操作和项目文件”命令菜单 | PASS | `evidence/16-sidebar-search.png` |
| SIDE-04 | 全局搜索查询 | 在搜索框输入 `TokenLens` | 显示搜索结果或空状态 | 整个主区崩溃为“ChatGPT 遇到了问题”，控制台异常 `TypeError: Cannot read properties of undefined (reading 'username')` | **FAIL（P0）** | `evidence/17-sidebar-search-results.png`、`logs/global-search-crash.json` |
| SIDE-05 | 会话列表 | 重载后观察侧栏 | 历史聊天可加载 | 短暂显示“正在加载聊天”后加载出历史会话；可点开 | PASS（重载后） | `evidence/27-after-reload-loaded.png` |

根因证据：`logs/global-search-crash.json` 中堆栈指向 `864349.a9233faed1.js` 的 `flatMap(e=>e.username)`；直接请求 `https://localhost:8000/backend-api/profiles/?query=TokenLens&limit=10&offset=0` 返回 `{}`，而不是带 `items` 的分页对象。

## 4. 插件

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| PLG-01 | 插件页与已安装列表 | 点击侧栏“插件” | 显示插件目录与已安装列表 | 正常显示：Gmail、Google Drive、Remote Desktop Commander、Health、GitHub、Supabase 等；左侧已安装含 GitHub/Gmail/Google Calendar/Health/LaTeX/Ponytail/Product Design | PASS | `evidence/31-plugin-add.png`、`evidence/04-plugins.png` |
| PLG-02 | 插件搜索 | 在“搜索插件”输入 `GitHub` | 返回匹配插件列表 | 显示“插件加载失败 / 重试”；后端 `GET /backend-api/ps/plugins/search?q=GitHub` 200，但返回单个 Google Drive 插件对象 `{id:"search", name:"google-drive"}`，无 `plugins`/`pagination` | **FAIL（P0）** | `evidence/35-plugin-search-after-reload.png`、`logs/plugin-search-after-reload.json`、`logs/plugin-search-api.json` |
| PLG-03 | 插件详情 | 插件列表点击 `GitHub` | GitHub 详情：名称、简介、GitHub 技能 | 详情页标题是 GitHub，但内容为 Google Drive 的默认提示词和 `google-docs/google-drive/...` 5 个技能，版本 `0.1.28` | **FAIL（P1）** | `evidence/06-plugin-detail-github.png`、`logs/plugin-detail-github-full.json` |
| PLG-04 | 远程插件包同步 | 读 Codex 运行日志 | 已安装远程插件能下载/更新 | 多条 `skipping remote installed plugin bundle download ... backend did not return a download URL`，涉及 GitHub、Gmail、Google Calendar、Health、visualize、product-design、work-pets、plugin-management | **FAIL（P1）** | `logs/codex-errors-targeted.txt`、`logs/codex-logs-summary.txt` |
| PLG-05 | 添加插件入口 | 点击“添加” | 打开安装菜单/对话框 | 点击后无可见菜单或对话框（当前截图仍停留在插件列表） | BLOCKED（未验证） | `evidence/31-plugin-add.png` |

补充：`codex plugin list` 还有 `invalid remote plugin config id for 'Google Drive' in 'openai-curated-remote'` 警告，见 `logs/plugin-list.txt`；插件目录的远程 marketplace 列表本身不完整。

## 5. 资料库

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| LIB-01 | 打开资料库 | 点击侧栏“资料库” | 显示资料库/文件夹空状态 | 进入错误边界 `ChatGPT 遇到了问题 / 出了点问题。请重试以继续`；重载后复测仍复现 | **FAIL（P0）** | `evidence/03-library.png`、`evidence/33-library-crash-after-reload.png`、`logs/library-crash-after-reload.json` |
| LIB-02 | 资料库接口 | 直接请求 `/files/library/nodes`、`/files/library/favorites`、`POST /files/library`、`/aip/connectors/links/list_accessible` | 200 且形状符合客户端 | 前三个返回 200 空数组；`list_accessible` 的 link 只有 `id/connector_id/auth_status/...`，**没有 `scopes` 字段** | PASS（API 本身）/ FAIL（前端依赖） | `logs/library-api.json` |

根因证据：`logs/library-crash-after-reload.json` 的 `TypeError: Cannot read properties of undefined (reading 'toSorted')`，堆栈定位到 `434505.d614b4506f.js` 的 `e.scopes.toSorted()`；`lib/chatgpt-compat.mjs` 的 `githubConnectorLinkAsync()` 返回对象确实未包含 `scopes`。

## 6. 代码审查

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| CR-01 | 代码审查页加载 | 点击侧栏“代码审查” | 显示 PR 分组列表 | 页面加载，显示“我创建的”“待我审查”“需要我的团队审查” | PASS | `evidence/32-code-review-after-reload.png`、`evidence/07-code-review.png` |
| CR-02 | PR 详情 | 点击 `feat: update TokenLens to 1.0.6` | 显示标题、作者、分支、+/-、正文 | 详情完整：`+519 / -104`、分支 `codex/tokenlens-1.0.6`、正文和标签均加载 | PASS | `evidence/08-code-review-detail.png` |
| CR-03 | 待我审查分组 | 展开或观察 `待我审查` | 空状态显示“无拉取请求”，有数据则显示 PR | 显示 `无法加载 Pull Request / 展开显示`；后端 `gh-pr-search` 的 `review_requested` 返回 `totalCount:0, entries:[]` | **FAIL（P1）** | `evidence/32-code-review-after-reload.png`、`logs/gh-pr-search-review-requested.json` |
| CR-04 | 我创建的完整列表 | 观察“我创建的”分组 | 所有条目可加载 | `feat: update...` 与 `Fixed the unusually...` 可显示；第三个占位为 `无法加载 Pull Request`（页面共 2 个同类错误） | **FAIL（P1）** | `evidence/32-code-review-after-reload.png`、`logs/summaries-two-prs.json` |
| CR-05 | PR 检查状态 | 打开任意 PR 详情 | 检查状态最终确定 | 顶部按钮持续显示“正在检查…”（疑似无 checks 数据/请求） | WARN（疑似） | `evidence/08-code-review-detail.png` |

补充：`gh-pr-search` 的 `authored` 实际返回 2 条，均带 `pullRequest`/`author`；`summaries` 对两条均返回 `status:"success"`。因此 `无法加载 Pull Request` 更像前端对空分组/分页或额外占位条目的处理缺陷，而不是单纯的 GitHub API 不可达。

## 7. 设置

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| SET-01 | 打开设置 | 点头像 → 设置 | 打开设置页 | `账户` 页打开，显示虚拟账号 `Local`、套餐 `Pro`、`local@codexplus.invalid` | PASS | `evidence/12-settings.png`、`evidence/11-profile-menu.png` |
| SET-02 | 配置页 | 左侧点“配置” | 显示批准策略、沙盒、网页搜索、输出详细程度、推理摘要 | 全部显示，值为 `从不请求审批 / 完整访问权限 / 实时 / 低 / 简洁` | PASS | `evidence/13-settings-config.png` |
| SET-03 | 设置写回 | 点“输出详细程度”从“低”选“中”，再选回“低” | UI 更新且控件不被错误禁用 | `中`→`低` 均成功；控件保持可点击；`config.toml` 最终 `model_verbosity = "low"` | PASS | `evidence/20-settings-verbosity-dropdown.png`、`evidence/21-settings-verbosity-after-select.png` |
| SET-04 | 连接页 | 设置左侧点“连接” | 打开设置子页 | 打开“连接 / 控制此电脑 / 控制其他设备 / SSH”页面（注意：此页是远程控制，不是 MCP 配置） | PASS | `evidence/19-settings-connections.png` |
| SET-05 | Ctrl+, 快捷键 | 按 `Ctrl+,` | 打开设置 | 未单独验证；README 已知限制称此构建不稳定 | NOT TESTED | — |

## 8. MCP

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| MCP-01 | MCP 配置列表 | `codex mcp list --json` | 列出配置的 MCP 服务 | 5 个：cua_repl、hindsight、magpie、magpie-image、node_repl，均 enabled | PASS | `logs/mcp-list.json` |
| MCP-02 | magpie-image stdio | `node qa/.../mcp-probe.mjs magpie.exe mcp image` | initialize + tools/list 成功 | `serverInfo.name=magpie-image`，3 个工具：generate_image/generate_video/generation_result | PASS | `logs/mcp-probe-magpie-image.json` |
| MCP-03 | hindsight stdio | 设 `HINDSIGHT_MCP_HARNESS=codex` 后 probe | initialize + tools/list 成功 | `serverInfo.name=hindsight`，8 个工具 | PASS | `logs/mcp-probe-hindsight.json` |
| MCP-04 | magpie 远程 HTTP | `POST http://127.0.0.1:3425/mcp/magpie/hub/codex` initialize | 200 + capabilities | 200，返回 `capabilities.tools.listChanged=true` 与工具说明 | PASS | `logs/codex-errors-targeted.txt`（相关 trace） |
| MCP-05 | codex_apps 远程 MCP | 读 `~/.codex/logs_2.sqlite` 最近日志 | 握手成功，工具可用 | 每 ~2 秒 `MCP server startup failed server_name="codex_apps" error=handshaking with MCP server failed: expect initialized result, but received: Some(EmptyResult(EmptyObject))`；兼容日志对应 `mcp:server/discover 200`，直接请求 `server/discover` 返回 `{"result":{}}` | **FAIL（P0）** | `logs/codex-errors-targeted.txt`、`logs/codex-logs-summary.txt`、`logs/ps-mcp-server-discover.json` |
| MCP-06 | doctor MCP 警告 | `codex doctor` | 无 MCP 配置警告 | `node_repl` 缺少 `BROWSER_USE_ACCESS_EXECUTOR_ID`、`BROWSER_USE_ACCESS_PIPE_PATH`、`BROWSER_USE_ACCESS_VERIFYING_IDENTITY`、`CODEX_WINDOWS_REGISTERED_CORE` | WARN（P2） | `logs/codex-doctor.txt` |
| MCP-07 | 桌面端 MCP UI | 搜索设置页中的 `MCP` | 有 MCP 管理页 | 设置页无 `MCP` 字样/入口；只能通过 CLI/config 管理 | INFO | `evidence/12-settings.png`、`evidence/13-settings-config.png` |

根因证据：`lib/chatgpt-compat.mjs` 的 `mcpReply()` 只处理 `initialize / tools/list / tools/call / resources/list / prompts/list`，未处理客户端实际发送的 `server/discover`；该分支落到默认 `result:{}`，客户端因此收到 `EmptyResult(EmptyObject)`。这同时解释了频繁的 `codex_apps` 重连。

## 9. 健康页

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| HEA-01 | 健康页打开 | 点击侧栏“健康” | 显示健康首页或连接引导 | 页面打开，显示 Apple Health 等数据源列表 | PASS | `evidence/34-health-after-reload.png`、`evidence/10-health.png` |
| HEA-02 | 健康连接状态 | 观察页面主体 | 真实连接状态；未连接时只显示未连接状态 | 显示“目前无法连接‘健康’ / 重试”，但同时列出 Apple Health、Stanford、Mayo Clinic 等全部“已同步”，状态自相矛盾 | **FAIL（P1）** | `evidence/34-health-after-reload.png` |

## 10. 跨项与稳定性

| ID | 检查项 | 复现步骤 | 预期 | 实际 | 结果 | 证据 |
|---|---|---|---|---|---|---|
| X-01 | renderer 重载后 CDP 接管 | `Page.reload` 后读页面 | 页面可恢复，takeover 仍连接 | 重载后首页正常，模型目录变为 magpie，发送消息成功；takeover 仍 connected | PASS | `evidence/27-after-reload-loaded.png`、`evidence/29-send-after-reload.png` |
| X-02 | 错误恢复路径 | 资料库/搜索崩溃后点“重试”/“前往首页” | 能恢复 | “重试”不恢复；“前往首页”可恢复首页 | WARN | `evidence/00-baseline-error.png`、`evidence/17-sidebar-search-results.png` |
| X-03 | 控制台/网络健康 | 各页面操作并读日志 | 无持续 ERROR/重连 | 大量 401/502、MCP `codex_apps` 重连、插件下载失败 | **FAIL（P0/P1）** | `logs/codex-errors-targeted.txt`、`logs/codex-logs-summary.txt` |

## 11. 疑似缺陷清单（按严重度）

| ID | 严重度 | 区域 | 现象 | 根因/证据 | 建议修复方向（不在本轮实施） |
|---|---|---|---|---|---|
| DEF-01 | P0 | 资料库 | 打开即整页崩溃 | `aip/connectors/links/list_accessible` 返回的 link 缺 `scopes`；客户端 `e.scopes.toSorted()`。见 `logs/library-crash-after-reload.json`、`logs/library-api.json`、`lib/chatgpt-compat.mjs` `githubConnectorLinkAsync()` | 在 link 与 items 中补 `scopes: []`（并保留 `link_id`） |
| DEF-02 | P0 | 全局搜索 | 输入关键词整页崩溃 | `GET /profiles/?...` 返回 `{}`；客户端 `flatMap(e=>e.username)`。见 `logs/global-search-crash.json` | 为 `/profiles/` 返回 `{items:[],has_more:false,offset:0,limit:N}` 等分页形状 |
| DEF-03 | P0 | 模型/聊天 | 首次打开消息卡死，日志 401/502 | `config.toml` 缺 `model_provider`/`model_catalog_json`；`codex doctor` 显示 `model group/dp · openai`；首开模型 `gpt-6.2-sol` 走 OpenAI 路径返回 502，见 `logs/codex-errors-targeted.txt` | 恢复插件注入字段，或让插件检测 `configOk=false` 时在面板明确报错并自动修复 |
| DEF-04 | P0 | MCP | `codex_apps` 每 2 秒握手失败/重连 | `mcpReply()` 未实现 `server/discover`，返回空 result；日志见 `logs/codex-errors-targeted.txt`，直接探测见 `logs/ps-mcp-server-discover.json` | 增加 `server/discover`（及未知方法的标准 JSON-RPC 错误）响应 |
| DEF-05 | P1 | 插件搜索 | 搜索“GitHub”显示“插件加载失败” | `/ps/plugins/search` 返回单个 Google Drive 对象，无 `plugins`/`pagination`；客户端代码见 `logs/asar-plugin-search.txt` | 按 `plugins` 数组 + `pagination.next_page_token` 返回，并按 `q` 过滤 |
| DEF-06 | P1 | 插件详情 | GitHub 详情显示 Google Drive 技能/提示词 | `pluginReply()` 对任意 `/ps/plugins/<id>` 使用模板 fallback；`logs/plugin-detail-github-full.json` 显示 5 个 google-* 技能 | 为每个插件 id 返回对应 release/skills；缺少详情时明确 404，而不是复用 Drive 模板 |
| DEF-07 | P1 | 插件同步 | 远程插件更新/安装缺下载 URL | `codex_core_plugins::remote_installed_plugin_sync` 多条 `backend did not return a download URL`，见 `logs/codex-errors-targeted.txt` | 为 remote plugin 返回 `bundle_download_url` 或关闭远程同步 |
| DEF-08 | P1 | 代码审查 | `待我审查` 与部分条目显示“无法加载 Pull Request” | `review_requested` 返回空，`summaries` 两条都 success；前端仍渲染 2 个错误占位。见 `logs/gh-pr-search-review-requested.json`、`logs/summaries-two-prs.json`、`evidence/32-code-review-after-reload.png` | 修正空分组/分页状态；核对 `gh-pr-search` 与新客户端列表映射 |
| DEF-09 | P1 | 健康页 | “无法连接”同时显示全部“已同步” | 页面数据源来自录制兜底，没有真实健康连接；见 `evidence/34-health-after-reload.png` | 接入真实健康数据源，或在未连接时隐藏“已同步” |
| DEF-10 | P2 | 设置/MCP | doctor 报 `node_repl` 缺 4 个环境变量；threads DB 3 个问题 | `logs/codex-doctor.txt` | 启动时注入 MCP 环境变量；修复/清理 rollout 索引 |
| DEF-11 | P2 | 插件面板 | `enabled=true` 但 `injected=false`、`configOk=false` | `logs/baseline.json`、`/api/state` | 面板显示真实注入状态；`configOk` 变化时提示重开/重启 |
| DEF-12 | P2 | 模型选择 | 仍有“选择模型已锁定 / 已达到使用限额”文案 | `evidence/28-model-picker-after-reload.png` | 解锁后移除/条件化文案，避免误导 |

## 12. 复现命令

```powershell
cd "E:\codex目录\codex工具箱"

# 1) 目标与页面文本
node qa/acceptance-2026-12-03/cdp.mjs targets
node qa/acceptance-2026-12-03/cdp.mjs text

# 2) 截图
node qa/acceptance-2026-12-03/cdp.mjs shot qa/acceptance-2026-12-03/evidence/recheck.png

# 3) 资料库崩溃（先到首页）
node qa/acceptance-2026-12-03/cdp.mjs click-text "首页"
node qa/acceptance-2026-12-03/capture.mjs qa/acceptance-2026-12-03/logs/recheck-library.json "资料库" 5000

# 4) 全局搜索崩溃（先回首页，再点搜索，再输入）
node qa/acceptance-2026-12-03/cdp.mjs click-selector '[aria-label="搜索"]'
node qa/acceptance-2026-12-03/capture.mjs qa/acceptance-2026-12-03/logs/recheck-search.json 'type:input[placeholder="搜索 ChatGPT"]:TokenLens' 5000

# 5) 插件搜索
node qa/acceptance-2026-12-03/cdp.mjs click-text "插件"
node qa/acceptance-2026-12-03/capture.mjs qa/acceptance-2026-12-03/logs/recheck-plugin-search.json 'type:input[placeholder="搜索插件"]:GitHub' 4000

# 6) 模型/聊天（重载后）
node qa/acceptance-2026-12-03/cdp.mjs reload
node qa/acceptance-2026-12-03/cdp.mjs click-text "新聊天"
node qa/acceptance-2026-12-03/cdp.mjs eval "(()=>{const e=document.querySelector('[contenteditable=true][role=textbox]');e.focus();document.execCommand('insertText',false,'回复 OK');return e.innerText})()"
node qa/acceptance-2026-12-03/cdp.mjs key Enter

# 7) MCP 快速检查
$env:CODEX_CA_CERTIFICATE='<USERPROFILE>\.config\magpie\codex-toolbox-localhost-cert.pem'
& 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1123.12889.0_x64__2p2nqsd0c76g0\app\resources\codex.exe' mcp list --json
```

## 13. 证据索引

- 机器可读矩阵：`qa/acceptance-2026-12-03/matrix.csv`、`qa/acceptance-2026-12-03/matrix.json`
- 截图：`qa/acceptance-2026-12-03/evidence/`
- 请求/异常/CLI 原始记录：`qa/acceptance-2026-12-03/logs/`
- 基线：`logs/baseline.json`
- 资料库：`logs/library-crash-after-reload.json`、`logs/library-api.json`
- 全局搜索：`logs/global-search-crash.json`
- 插件：`logs/plugin-search-after-reload.json`、`logs/plugin-search-api.json`、`logs/plugin-detail-github-full.json`
- 代码审查：`logs/gh-pr-search-authored.json`、`logs/gh-pr-search-review-requested.json`、`logs/summaries-two-prs.json`
- MCP：`logs/mcp-list.json`、`logs/codex-errors-targeted.txt`、`logs/codex-doctor.txt`、`logs/ps-mcp-server-discover.json`
- 完整 Codex 日志摘要：`logs/codex-logs-summary.txt`

> 说明：本轮未修改 `index.mjs`、`lib/`、`page/`、`ui/` 或任何产品代码；新增的 `qa/acceptance-2026-12-03/` 仅用于验收驱动与证据保存。
