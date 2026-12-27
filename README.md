# codex工具箱

magpie 侧栏插件。面板从上往下四个开关：**注入**、**皮肤**、**任务仪表盘**、**Codex 斜杠技能**，每个开关一行说明，无页面脚本、无设计台。注入走 `config.toml` 局部补丁 + 9229 CDP 接管；皮肤、任务仪表盘、斜杠技能是各自的后台宿主，由插件服务统一托管（`lib/host-supervisor.mjs`、`lib/hosts.mjs`、`lib/slash-host.mjs`）。

## 做法

三条互补路径，都由这一个开关控制（Codex 启动时自动接管）：

1. **cc-switch 式的 live 配置局部补丁**：只改 `~/.codex/config.toml` 里 magpie 接入和设置页需要的关键字段，保留其它字节、注释、顺序与用户已改的设置值；`auth.json` 通过备份与还原的虚拟登录路径处理，Codex 安装文件保持原样。开开关前把原始配置文本存进 `~/.config/magpie/codex-toolbox-state.json`，关开关时只还原插件自己写过的字段，用户在注入期间改过的值继续保留。还原时按「当前值 == 当时注入的值」逐项判断，用的是 state.json 里记着的网关与模型（网关端口变了也不会误判）；原始文本优先取 state.json，state.json 里没有就退回 `~/.codex/config.toml.codex-toolbox.bak`。只有当前配置仍然处于插件注入形态（`model_provider = "magpie"` 且 `openai_base_url` 指向记录的网关）时才还原；配置已被 magpie 等其它程序改写时整段不动，避免误删它们写入的 `model` / `openai_base_url` / `chatgpt_base_url`。开启前如果解析出的网关端口等于插件面板端口（4399），直接报错拒绝写入——那个端口只会返回 403，不可能服务模型请求。

2. **Codex++ 式的运行时自动接管**：Codex 26.1120 在本机默认监听 `127.0.0.1:9229` 的 CDP。开关开启后，插件服务轮询该端口，发现 `app://-/index.html` 的 page target 就通过 `Target.attachToTarget` 连接，并用 `Page.addScriptToEvaluateOnNewDocument` + `Runtime.evaluate` 注入 `lib/unlock.js`：遍历 React fiber 把 auth context 的 `authMethod` 伪装为 `chatgpt`、把组件 `disabled` props 置为 `false`，再用 MutationObserver 持续移除 DOM 上的禁用属性。页面重载会自动重新注入；Codex 晚于开关启动也会被检测到。目标选择只接受 `app://` 页面。

3. **Codex++ 式的虚拟账号 + 本地兼容服务**：`config.toml` 写 `chatgpt_base_url = "https://localhost:8000/backend-api/"` 并给 `model_providers.magpie` 声明 `requires_openai_auth = true`；`auth.json` 写虚拟 ChatGPT 登录并保留原有 `OPENAI_API_KEY`，写前备份到 `auth.json.codex-toolbox-virtual.bak`，支持已有 API Key 或 ChatGPT 登录，关开关时按备份还原并校验字节一致；`lib/chatgpt-compat.mjs` 在固定端口 8000 起 HTTPS 服务，只绑定 `127.0.0.1` 与 `::1`，用 `compat/recordings.json`（47 条脱敏录制）应答 `/backend-api/*`。首次开启会用 openssl 在 `~/.config/magpie/` 现场生成 CN=localhost 的 leaf 证书与私钥，按 SHA-1 指纹加入当前用户根证书，关开关时按指纹撤销（根存储和个人存储一起清）；旧版本内置的证书与私钥已从仓库移除，旧指纹也会在首次开启时清理。模型请求仍走 magpie 供应商自带的 `experimental_bearer_token`。四个启动环境变量写进 `HKCU\Environment`，写之前先把用户原来的值存进 `~/.config/magpie/codex-toolbox-env.json`，关开关时原样写回；写完广播一次 `WM_SETTINGCHANGE`，让从桌面启动的 Codex 也能看到。兼容服务与面板服务由两个 Windows 计划任务常驻，启动命令经 `compat/run-hidden.vbs` 隐藏控制台窗口。

实证依据：`Browser.getVersion` / `Page.enable` / `DOM.getDocument` / `Runtime.evaluate` 在 9229 全部返回；官方 issue openai/codex#46382 确认 432 `Workspace routing is unavailable` 是桌面端已知问题。

假后端的三层兜底（决定「解锁」是不是假的）：

1. **录制命中**：`compat/recordings.json` 里精确命中 `METHOD /path` 的直接回放；
2. **模板兜底**：没命中但属于已知路径族时用模板合成——`/ps/plugins/<任意 id>` 用录制里的插件详情当模板（目录里 171 个插件，原来只有 5 个有详情，点开其余全是 `{}`，CLI 解析报 `missing field id`）；`/accounts/<任意 id>/check` 回放录制好的账号数据；`/aip/connectors/<id>` 同理；
3. **权限改写**：回放与合成的结果都会把 `status` / `installation_policy` / `disabled_reason` / `eligible_plan_types` 改写成「可用」——录的是别人账号当时的状态，原样回放等于把「管理员禁用 / 套餐不符」也一起回放。

客户端的期望结构是从它自己的代码里挖出来再对齐的（`webview.asar` 里的 zod schema 与读取点），不是猜的：

| 接口 | 客户端读什么 | 应答 |
|------|--------------|------|
| `/files/library/nodes` | `items[].id` / `items[].name` / `items[].kind` | 目录节点数组（目录树、收藏夹、文件夹页都走它） |
| `/files/library`（browse，POST） | `items[]` 是**原始库记录**：读 `id` / `file_name` / `directory_id` / `last_used_at` / `page_metadata`，自己补 `kind:"file"` | 原始记录数组 |
| `/files/library/favorites` | `items[].availability` / `items[].item` | `{"items":[],"cursor":null}` |
| `/files/library/mounted/capabilities` | `error` / `data.providers` | `{"error":null,"data":{"providers":{}}}` |
| `/conversation/init` | `conversation_id` / `model_limits` / `blocked_features` | 带 `conversation_id` 的对象 |
| `/ps/mcp` | JSON-RPC，`id` 必须回显 | `{"jsonrpc":"2.0","id":<请求里的 id>,"result":{...}}` |
| `/ps/plugins/batch` | `results[].requested_plugin_id` / `results[].plugin.release.interface` | `{"results":[{"requested_plugin_id":…,"plugin":{…,"release":{"interface":{…}}}}]}` |
| `/ps/plugins/list` | 每条都要有 `release.interface` | 171 条目录，每条补齐 `release` |
| `/accounts/check/v4-2023-04-27` | `accounts[].features` 里要有 `pages_document_download_button` | 录制数据 + 补 feature + `plan_type:"plus"` |

代码审查（GitHub 连接器）不是靠改录制实现的，是真的接上 GitHub：`/ps/mcp` 当作 Streamable HTTP 的 MCP 服务器（`initialize` 回 `mcp-session-id`，通知类请求回 202 空体），在里面挂一组 `github.*` 工具，每个工具的 `_meta` 同时带 `connector_name:"GitHub"`、`connector_id`、`link_id`、`_codex_apps.contains_mcp_source:true`。客户端只认这三样齐全的工具：`connector_name` 认身份，`connector_id` + `link_id` 认连接，缺一样它的 `accountLinkId` 就是 `undefined`，页面永远停在「无法加载代码审查」。工具本身由本机的 `gh` CLI 实现（`lib/github-tools.mjs`），所以读到的是真实仓库、真实 PR、真实 diff。

`codex_apps` 是 Codex 保留名：app-server 把它指向 `chatgpt_base_url`（本机就是 `https://localhost:8000`），走 HTTP，不接受本地 stdio 配置。

代码审查侧边栏与详情用到的接口（形状同样来自客户端 zod）：

| 接口 | 应答 |
|------|------|
| `GET /aip/connectors/<官方 GitHub 连接器 id>/link` | `{"link":{"id":…,"connector_id":…,"auth_status":"ACTIVE","unavailable_reason":null,"connector_status":"ENABLED"}}` — 必须包一层 `link`，客户端解构出 `link` 后直接返回它，少包一层它就报 `data is undefined` |
| `GET /wham/github/connections` | `[{hostname,login,connectorId,accountLinkId,connection:{…}}]` |
| `POST /wham/github/operations/account` | `{"currentUser":{"status":"success","account":{…}}}` |
| `POST /wham/github/operations/searches` | 数组，一个搜索一个元素；元素里 `pages[].items[]`，item 要有 `url` / `pullRequest` / `title` / `updatedAt` / `state` / `isDraft` / `author*` |
| `POST /wham/github/operations/search-pull-requests` | `{"status":"success","items":[…],"nextCursor":null,"paginationIncomplete":false,"failedRelationships":[]}` |
| `POST /wham/github/operations/review-metadata` | `{"data":{"p0":{"pullRequest":{"state":"OPEN","isDraft":…,"updatedAt":…,"reviewDecision":…}}}}`，键是 `p0`、`p1`…，顺序和请求里的 `pullRequests` 一致 |
| `POST /wham/github/operations/summaries` | 数组，一个 PR 一个元素，元素要符合 `gh-pr-summary` 的 zod（`canMerge` / `checks` / `checksComplete` / `ciStatus` / `headRepository` / `headRevision` / `mergeBlocker` / `state` …） |
| `POST /wham/github/operations/gh-pr-summary` / `-metadata-v2` / `-reviews` / `-discussion` / `-body` / `-diff` / `-stack` / `-labels` | 各自 zod 对应的对象；少一个必填字段整条查询就失败，页面显示「PR 状态不可用」或「无法加载 Pull Request」 |

`gh` 走本机代理时对 `api.github.com` 会偶发 TLS 握手超时，所以默认**绕过代理**直连（`NO_PROXY=*`），失败重试三次；要走代理就设 `CODEX_TOOLBOX_GH_PROXY`。这些 GitHub 请求是异步的：后端只有一个线程，同步调 `gh` 会把 HTTPS 服务整个堵住，几个并发搜索一叠加，渲染进程的请求就会超时崩掉。

`lib/github-mcp.mjs` 是同一组工具的 stdio 版，给需要走 MCP 的场合用。

资料库的两条路不能混：browse（`POST /files/library`）只列**文件**，每条是原始记录，客户端会自己包成 `{node:{…}}`；目录走 `GET /files/library/nodes`，那里每条是节点（`name` / `kind:"directory"`）。早先 browse 也回 `{node:{…}}`，客户端把整条当原始记录读，于是 `name` 变 `undefined`、`id` 被埋进 `node.node`，渲染期 `node.id.split()` 直接抛错，整页崩成「出了点问题」。

批量移植：`tools/extract-api-shapes.mjs` 从客户端包里抽出**全部 1249 个接口路径**，再对其中能定位到响应字段的 430 个生成应答模板，写进 `compat/api-shapes.json`。应答由 `lib/compat-resolver.mjs`（compatibility response resolver）统一决定来源，真实顺序是：`replyForAsync` 先匹配 GitHub 精确路由（连接、PR 搜索、评审、diff、connector link 等，走真实 `gh`）→ 同步来源 `replyFor` 依次为 token / well-known 404 / 插件目录 / 手写专用路由（eligibility、beacons、tpp、accounts settings 与 policy、`HAND_WRITTEN_SHAPES`）/ 精确录制 / 插件模板 / library / conversation / 形状目录 / 通用合成兜底。`/ps/mcp` 不在这个 resolver 里，由 HTTP 入口单独处理。客户端升级后重跑一次即可刷新形状目录：

```
node tools/extract-api-shapes.mjs "C:\Program Files\WindowsApps\OpenAI.Codex_<版本>_x64__2p2nqsd0c76g0\app\resources\webview.asar" compat/api-shapes.json
```

`POST /backend-api/wham/statsig/bootstrap` 里的 `hidden_plugin_ids` 会被清空——录制那份把 `code-review@openai-bundled`、`openai-library@openai-curated-remote` 等官方内置插件列在隐藏名单里，不清掉就看不到「代码审查」这类入口。

工作空间设置也必须有形状：客户端 `accounts/settings` 查询打的是 `GET /accounts/{account_id}/settings`，取回后直接读 `data.beta_settings["workspace_policy"]`（**没有可选链**），查询一旦 error 或首次取数后又在 refetch 里 pending，聊天框就挂上「无法加载工作空间设置 / 请重试以继续聊天」的 `workspacePolicy.loadError` toast，把输入框挡住。以前这个路径落到通用兜底 `{}`，`beta_settings` 是 undefined，正好踩中。现在按账号 id 单独应答：`beta_settings` / `permissions` / `flags` / `settings` 等容器齐全、**不写 `workspace_policy` 键**（= 没有待确认策略，闸门判定 hidden，聊天恢复），`wham_access` / `wham_local_access` 置真以免误关工作空间版云端 Codex；`/accounts/{id}/workspace_policy` 与 `/workspace_policy/acknowledge` 回 `workspace_policy: null` / `policy_hash: null`，不弹确认框。

每个请求都记一行到 `~/.config/magpie/codex-toolbox-compat.log`（`METHOD /path -> recorded|template|library|conversation|shape|synthetic 状态码`），用于查哪些接口还是兜底的。要看请求体与应答体，放一个空文件 `~/.config/magpie/codex-toolbox-trace`（或设 `CODEX_TOOLBOX_TRACE=1`），详细内容会写进 `codex-toolbox-trace.log`；删掉标志文件即停。

资料库里的文件夹是**本地持久化**的：`POST /files/library/directories` 建目录，节点存进 `~/.config/magpie/codex-toolbox-library.json`，`GET /files/library/nodes` 再读回来。客户端要 `id` 非空且长度 ≥1，所以应答里必须有 `id`。

官方内置插件本地缺失时用 `codex.exe plugin add <name>@openai-bundled` 装（`chrome` / `latex` / `plan` / `deep-research` 都在市场里；`code-review` 不在，需要自己造一份 `.codex-plugin/plugin.json` + `skills/<name>/SKILL.md` 再加进市场清单）。插件清单和 `config.toml` 的 `[plugins."…"]` 开关是两回事：市场里有不等于装了，app-server 只认本地缓存目录里的已安装插件，日志里会报 `failed to load plugin: plugin is not installed`。

## 皮肤 / 任务仪表盘（两个宿主开关）

皮肤与任务仪表盘本质都是「等 Codex 的 9229 CDP → 附着 → 注入脚本」的常驻宿主：皮肤是 `codex皮肤\skin-host.ps1` 注入 `skin.js`，仪表盘是 `codex任务仪表盘\standalone\tokenlens-host.mjs` 注入 `tokenlens.js`（带自己的 `__tokenlensHostBinding` RPC 与 rollout-history 回读）。因此不把它们并进插件的单条 CDP 连接（那要重写 TokenLens 的 RPC），而是由 `lib/hosts.mjs` 把两个宿主当**受管子进程**：

- 开关开 = 拉起对应宿主，开关关 = `taskkill /T /F` 杀进程树；`GET /api/hosts/state` 看两个宿主的 `enabled / running / pid / script / exists / lastError`。
- 开关位置由用户期望状态决定；进程运行、功能就绪、操作阶段和失败原因单独报告。初次启动失败可回弹为关，运行中退出且仍期望开启时由 watchdog 退避重试。
- 插件服务启动时按 `~/.config/magpie/codex-toolbox-hosts.json` 对账：先清掉启动命令与所属脚本路径匹配的孤儿进程，再按开关状态重新拉起；看门狗每 20s 检查一次，宿主异常退出且开关仍开则重拉。
- 首次对账会 best-effort 注销旧的独立计划任务 `TokenLens Host` / `Codex Skin Host`，避免与子进程双开。两个宿主的代码是**随插件一起发布的副本**，放在 `hosts/skin` 与 `hosts/tokenlens`（不引用同级的独立仓库）：`hosts/skin/skin.js` + `skin-host.ps1`，`hosts/tokenlens/tokenlens.js` + `standalone/tokenlens-host.mjs`（含 adapter、rollout-history）。可用环境变量 `SKIN_DIR` / `TOKENLENS_DIR` 指向别处的副本。
- 前提与注入相同：用户环境变量 `BUILD_FLAVOR=dev` + `CODEX_ELECTRON_CHROMIUM_SWITCHES`（Codex 在 9229 上开 CDP）。皮肤「检查更新」按钮依赖 `skin-host.ps1` 装的 `Runtime.addBinding`，走子进程方式时保持可用。
- 两个注入副本的界面口径（2026-12-07）：皮肤去掉输入框外面的衬底和 1px 内发光亮边，保留卡片原生 22px 圆角，背景透明度与模糊度由合并面板控制，被清掉的是 `footer-` 容器的 `::before` 渐变与 `::after` 实色块（`--color-surface` #354552）：它们在卡片透明化尝试和原生半透明底下都会从卡片外围与下半截透出一整块灰蓝板。皮肤开启时这两层 `background:none`，壁纸铺到卡片边缘；关闭时随 html 类失效原样恢复（对比截图 `qa/skin-composer-2026-12-06/before.png` / `final-composer.png`，卡片内像素均差 15.8/765，外围均差 102.5/765）。仪表盘的 tok/s 读数紧跟可见权限按钮右缘 6px（`data-placement="composer-access"`），兼容绝对定位层和新版 flex 权限控件布局。
- **分支菜单旁的 git 增减徽标（2026-12-07）**：客户端原生分支菜单只有未提交文件数、没有 +/− 行数（行数统计 `branch-diff-stats` 只接代码审查面板）。插件在面板进程用本地 `git diff --shortstat HEAD` + `status --porcelain` 算工作区增减与未提交数（有上游时另给 ahead/behind），经 takeover 的同一条 CDP 连接每 5s 推给渲染器：分支按钮（`data-composer-navigation-target="branch"`）旁挂徽标，分支菜单打开时再把同一行 +/− 插进菜单内选中分支项下面（`role="menu"` 含「本地分支」文本才命中，1s tick 补挂，菜单重渲染不丢）。非 git 会话两处都不显示。数据链路不走假后端、不新增端口；检测当前仓库优先「可见 composer」的 React fiber 上的 `gitRootForStartingState`/`worktreeEnvironmentWorkspaceRoot`（隐藏预热 composer 的 fiber 会指错会话，必须按 rect 宽度挑可见的那个），回落分支按钮 fiber cwd，再回落 Query 缓存 git metadata。模块 `lib/git-badge.mjs`，渲染在 `lib/unlock.js`（v3 版本接管），`takeover.pushExpression` 复用单连接。关注入即停推送。

## Codex 斜杠技能（宿主开关）

把本地 Skills 并入 Codex 输入框的 `/` 命令菜单（移植自 SkillBox `skills快捷调用` 的斜杠功能）。客户端本来就有 `skills/list` 数据与 `insertSkillMentionAtSelection`，只是没有把技能列进 `/` 菜单；载荷在渲染器里包装 `Array.prototype.filter`，在客户端过滤命令列表时把 React Query 缓存里的技能项并进去（`triggers:["/"]`、`group:"Skills"`，按 `id` 去重），`$` 触发保持原样。

- 宿主：`hosts/slash/slash-host.ps1`（`lib/slash-host.mjs` 拉起）。与皮肤/仪表盘同一套路——等 9229 CDP、附着 `app://` 页面、`Page.addScriptToEvaluateOnNewDocument` + `Runtime.evaluate` 注入 `lib/slash-skills.js`；宿主每 2 秒重新探一次，Codex 重启或整页重载后自动补装。
- 开关状态是标记文件，不是进程存活：`~/.config/magpie/codex-toolbox-slash/` 下 `enabled`（开）、`disabled`（关）、`refresh`（重装一次）。宿主读标记、写 `status.json`（`state: running|disabled|waiting`）与 `slash-host.log`。开 = 写 enabled + refresh；关 = 写 disabled，若宿主不在跑先拉起来，**等待 `status.json` 确认本次唯一关闭请求已卸载载荷，并还原 `Array.prototype.filter`**；超时报告关闭未完成，保留重试信息。宿主起不来（缺脚本、启动失败）时开关回弹为关，原因显示在面板错误行。
- 面板上的 `Codex 斜杠技能` 开关是 `GET /api/host/slash?token=…`，与另外两个宿主开关同一套 busy / token / 回 HTML 规则；`/api/state` 与 `/api/hosts/state` 同时给出 `slash` 状态。
- 载荷的全局键是 `__codexToolboxSlash`，与 SkillBox 的 `__codexSlashSkills` 不同：两个宿主同时运行时各包一层 filter、按 id 去重，不会出现重复项（实测同页并存，菜单共 154 项）。
- **首次开启需要完全退出并重启 Codex**（与注入相同：9229 CDP 只在 Codex 启动时按环境变量打开）。重启后菜单立即出现；此后开关不需要再重启。
- `hosts/slash/slash-host.ps1` 必须保留 UTF-8 BOM：Windows PowerShell 5.1 会把无 BOM 文件按 ANSI 读，中文注释直接解析失败（实测 `Unexpected token '}'`）。
- 依赖客户端内部形状：查询键 `["skills", …]` 的 `skills/list` 数据与 `composerController.insertSkillMentionAtSelection`。Codex 升级改名后菜单项会静默消失（宿主日志仍只有 injected/refreshed），此时对照 `compat-resolver-deepening` 里的形状抓取重新确认。

## 动态壁纸（跟随「皮肤」开关，独立模块与生命周期）

静态与动态壁纸**合并为「设置 → 外观」下的一张「皮肤」卡片**（不新增独立「动态壁纸」标题或区块）：
- 第一排 **5 个静态槽位**（支持点击导入、切换、删除），下面一条横线分隔，横线下为 **4 列 5 行动态壁纸缩略图网格**（每页 20 个，带「视频/网页」角标和分页）。启动或重新扫描目录时，宿主先为当前页面恢复本地媒体请求拦截，再返回目录。视频加载失败时依次等待 1、2、4、8 秒恢复拦截并重试，切换壁纸时取消待执行的重试，无需重新选中。面板自动翻到当前动态壁纸所在页并显示选中框，找不到时显示第 1 页。底部分页按钮在输入框上方，输入框默认显示探测到的 Wallpaper Engine 路径，可手动改目录，右侧为恢复默认按钮。
- 右侧横线上方是 **8 项壁纸滑杆**（色温/饱和度/对比度/缩放/透明度/模糊度/左右移动/上下移动）：选中动态壁纸时修改该动态壁纸的**独立参数**（`controlsById` 按壁纸 ID 存储），选中静态槽位时修改静态壁纸参数（仍存 `codexSkin.v1`），两套参数互不污染。
- 第一条横线下方分别调节侧边栏和输入框的背景，透明度从 0（不透明）到 100（全透明），模糊度从 0 到 100 对应 0 到 40px。侧边栏默认透明度 30、模糊度 30，输入框默认透明度 15、模糊度 25。
- 第二条横线下方有左侧高亮颜色、左侧高亮强度、文字颜色、工作区文字可见 4 项。选中会话标题保持白色，左侧没有粗条。文字颜色滑到最左端可恢复白色。
- 工作区文字可见默认 48，向右加深文字底色，调到 0 关闭底色和磨砂。原有磨砂透明度按 100 减去原值换算。消息底色圆角为 5px，助手回复按正文宽度收边，左右各留 10px、上下各留 6px。
- 用「在新窗口中打开」打开会话后，可以在原窗口拖动滑块，在新窗口同步预览静态或动态壁纸和文字效果。
- 两条横线下的设置保存在 `codexSkin.dynamic.v1` 的 `surfaces`，静态和动态壁纸共用，随壁纸显示生效。「恢复默认」只重置当前壁纸，保留这些设置。
- **互斥切换**：选中动态壁纸时静态壁纸层隐藏但保留静态 `activeSlot` 配置，再次点击当前动态卡片或点击上方任意静态槽位即关闭动态并恢复静态壁纸。

**边界与兼容设计（不破坏静态壁纸）**：
- **状态隔离与每壁纸独立参数**：动态壁纸参数按壁纸 ID 独立存进 `controlsById`（持久化到 `localStorage["codexSkin.dynamic.v1"]`），切换壁纸时各自恢复自己调过的参数，「恢复默认」只重置当前壁纸；扫描目录偏好写 `~/.config/magpie/codex-toolbox-dynamic-wallpaper.json`（设置文件的 `customDir`）。绝不修改静态壁纸的 `codexSkin.v1` 或 IndexedDB `codexSkin`。
- **静态/动态互斥但保留配置**：选中动态壁纸卡片即开启，再点一次当前卡片即关闭；点击任意已设置静态槽位（或导入新静态图激活槽位）会自动关闭动态并恢复静态壁纸。互斥只通过 `<html>.codex-dyn-on` 的 CSS 隐藏 `#codex-skin-wallpaper`，保留静态 `activeSlot` 不变。
- **进程与宿主托管**：动态壁纸宿主 `hosts/dynamic-wallpaper/dynamic-wallpaper-host.mjs` 由 `lib/hosts.mjs` 统一托管（`createHosts` 的第 3 个宿主条目，底层 `set` 保持单一职责）。面板「皮肤」开关通过 `index.mjs` → `setSkinWithDynamic()` 联动启动/停止它，因此不增加第 5 个面板开关；工具箱「皮肤」开关关闭时两者一起停，`dashboard`（任务仪表盘）完全不受影响。
- **零新端口 / 零新证书 / 不改页面 CSP**：Codex 主文档的 meta CSP 禁止加载 `http://127.0.0.1` 的媒体与框架，动态壁纸利用 `media-src` / `img-src` 原生允许 `https:` 的规则，虚拟映射到 `https://we-wallpaper.local/` 并由宿主通过 CDP `Fetch` 域拦截、按 `Range` 返回 `206` 字节切片（单次上限 4MB，支持 2GB 级大视频流式循环，不进整段内存）。宿主退出或断开超过 20s 时，渲染器看门狗自动卸载播放层并恢复静态壁纸。
- **视频与网页隔离执行**：
  - 视频类用 `<video muted loop playsinline>` 循环播放，监听 `visibilitychange` 在窗口隐藏时暂停、回前台恢复。
  - 网页类在 `<iframe sandbox="allow-scripts">`（opaque origin，无法访问父页面 DOM/存储）内运行：渲染器先插入带唯一 `title` token 的 `srcdoc` 占位文档，宿主 attach 到该 iframe target 开启 `Fetch` 拦截后，才用 `Page.setDocumentContent` 写入 HTML（保证图片/CSS 请求 100% 被拦截）。外链与内联 `<script>` 按 DOM 顺序通过 CDP `Runtime.evaluate` 在该 iframe 默认上下文执行（绕过 `script-src` 限制，不使用 `eval`），`x-shader` 等类型标签保留在 DOM。HTML 注释内的脚本不执行。
  - 已知边界：`scene`/`other` 类型壁纸依赖 Wallpaper Engine 专有运行时，目录扫描时直接排除并在分页栏显示跳过数量（本机约 86 个可内嵌项、跳过约 95 个）；网页壁纸内脚本主动发起的跨源 `fetch()` 受浏览器安全策略限制可能失败，但 `<img>`/`<video>`/CSS/字体等本地标签资源均可正常加载。
- **热接管与清理**：载荷 IIFE 暴露 `window.__codexDynWallpaperRuntime`，含 `VERSION` 与 `dispose()/shutdown()`；新版本注入时先调旧实例 `shutdown()` 完整移除 DOM、定时器、MutationObserver、播放器，并撤销动态 CSS 类。宿主每 5s 检测文件 `VERSION` 变化自动热替换，页面刷新后由 `Page.addScriptToEvaluateOnNewDocument` 自动恢复。

## 开

- 备份 `~/.codex/config.toml` → `config.toml.codex-toolbox.bak`；首次开启在用户配置目录生成自签 leaf 证书并加入当前用户根证书
- 局部补丁：magpie 网关与当前模型、`model_catalog_json`、缺失时补安全的权限/输出默认值、MCP、禁用 `codex-app-tools` 插件、关闭本地自动化调度、遥测关闭
- `auth.json` 先备份再写虚拟登录；设置 `CODEX_API_BASE_URL` / `CODEX_CA_CERTIFICATE` / `NODE_EXTRA_CA_CERTS` / `CODEX_REFRESH_TOKEN_URL_OVERRIDE` 四个用户环境变量（先存旧值，再广播 `WM_SETTINGCHANGE`）
- 启动仅绑定 loopback 的 8000 兼容服务；同时核验心跳、端口与进程身份。核心依赖及配置成功后提交启用状态，9229 CDP 接管独立报告并自动恢复。
- 核心开启步骤失败：按持久化操作记录补偿本次已尝试的步骤，保留失败原因和未完成的清理步骤。面板中断后自动恢复。

## 关

- 逐步执行且互不阻断，失败保留待重试的步骤：停兼容服务（确认原 PID 已退出）→ 还原四个环境变量（写回用户原值）→ 撤销证书 → 还原 `auth.json` → 还原 `config.toml` → 停注入脚本与 CDP 连接
- 兼容服务由 **magpie** 用自己的 bun 起子进程（`magpie-bun.exe "…/lib/compat-daemon.mjs"`），不是计划任务。关闭时重新确认端口 PID 和真实命令行后，仅终止已确认的原守护进程；但 magpie 会立刻重新拉起（新 pid），这属于 magpie 的服务生命周期，**不算关闭失败**——所以关掉后 8000 仍可能被占，属正常。注入状态与兼容守护进程实际健康状态独立报告。
- 打开与关闭都是 `<a>` 导航：服务端在 busy 或 token 不对时也返回渲染好的页面（原因写进页面错误行），不再把 `{"error":"busy",…}` 这类 JSON 当正文显示。
- `config.toml` 按 state.json 里保存的原值还原插件管理的字段。判定「是否仍处于注入态」用本插件专属的 `chatgpt_base_url`（`https://localhost:8000/backend-api/`）作签名——只看 `model_provider`/`openai_base_url` 会把 magpie 自己写的同名配置误判成还没关。
- 「不要回裸 JSON」的补丁同时覆盖 `/api/inject`、`/api/host/skin`、`/api/host/dashboard`、`/api/host/slash`；带 `Accept: application/json` 的调用仍拿 JSON。
- 备份文件保留作手动逃生

**关完需要重启 Codex**：`config.toml` 和环境变量只在进程启动时生效，重启前 Codex 仍在用旧配置。

## 架构生命周期

- 任务仪表盘显示当前速度和本轮平均速度。生成期间根据正文增量分语言估算，结算后用原始记录里的正文 token 数和输出时长校准。平均速度按本轮各段有效输出时长加权，新一轮开始时清空。隐藏推理和工具等待不计入。缺少有效样本时显示 --。400 tok/s 仅作为指针刻度。
- 上下文用量按会话读取最后一次请求及对应窗口。工具耗时用原始记录校准并合并重叠区间，Hook 耗时在明细中单列。柱状图按最近 200 次调用中的最大值设刻度，柱高与 token 数成正比。模型明细保留未知角色的用量。

- `lib/injection-lifecycle.mjs` 统一启停、恢复、计时与补偿；中断状态写入 `~/.config/magpie/codex-toolbox-injection-operation.json`。开启中断补偿已尝试步骤，关闭中断继续剩余清理；已开启时恢复失败保留已成功配置。
- `lib/daemon-lifecycle.mjs` 集中守护进程健康、所有权及启停。端口冲突保护其他进程，过期心跳先等待再确认是否需要重启。
- `lib/panel-switches.mjs` 统一四个开关的期望状态、互斥、操作反馈和启动恢复；忙碌返回 409，未完成关闭可重试。
- `lib/host-supervisor.mjs` 托管子进程的事件、退出、孤儿清理与退避；斜杠卸载保持独立确认协议。
- `lib/takeover.mjs` 在会话代际间隔离旧请求，验证载荷注册和执行，移除旧注册后关闭刷新；Git 徽标继续复用接管连接。

## 面板开关

`ui/index.html` 用 Uiverse.io 的 switch 源码（保留 MIT 版权注释）：`input:checked + .slider` 驱动白/蓝轨道和圆形滑块，`.4s` 过渡，`prefers-reduced-motion` 降级。开关下方有两行说明和一行错误位：失败原因由服务端填进 `__ERROR__`，转义后显示，没有错误时这行是空的、不占位。magpie 把插件页放进 sandboxed iframe 且拦截全部 CSS（外链和内联 `<style>` 都会被拦截），因此样式内联进 HTML 并把 CSP 调成 `style-src 'unsafe-inline'`，同时提供无需 CSS 的内联 SVG 滑块：CSS 可用时 `.svg-switch { display:none }` 走 Uiverse 动画版，CSS 被拦时 SVG 兜底仍可见。面板按设置卡片排版：标题一行，下面是一个圆角列表，每行标签与说明在左、开关右对齐，行间有分隔线；每个开关都是一条 `<a href="/api/inject|/api/host/skin|/api/host/dashboard?token=...">`，无页面 JavaScript；服务端等对应操作跑完再返回页面，所以看到的就是最终状态（注入等整条链，宿主开关等进程起/停）。`page/boot.js` 重定向时带 `_t` 时间戳绕开 webview 缓存。

Playwright 双环境验证：CSS 生效时 `.switch` 为 59.5×34、SVG 隐藏；移除 `<style>` 后 SVG 为 60×34 且可见，两种情况下蓝色开启态滑块都渲染出来。

## 安装

`magpie plugin add E:/codex目录/codex工具箱`

插件重载后若开关已是开启状态，服务启动时会自动恢复接管。首次开启需要 openssl 可执行文件；解析顺序为 PATH、Git for Windows、OpenSSL-Win64。

### 换一台机器只点「注入」能得到什么

开关复刻的是**注入机制**，不是这台机器上的数据。别人装完直接开，下面这些会自动出现：

- ChatGPT 侧栏入口出现、`account/read` 不再 432（虚拟登录 + 回放后端）
- 本地 HTTPS 8000 回放后端、CDP 9229 接管与热重载、4399 面板常驻
- `config.toml` 接到 magpie 网关，聊天走真实模型

下面这些**必须各机器自己做**，否则对应功能是残的：

| 前置条件 | 不做会怎样 |
|---|---|
| magpie 已安装并在跑（网关默认 `127.0.0.1:3425`，端口读 `gateway.json`，`MAGPIE_GATEWAY` 可覆盖） | 聊天直接失败：provider 指向一个没有服务的端口 |
| `magpie codex login api` | 模型清单为空。开关只写 `model_catalog_json = "magpie-models.json"`，这个文件由该命令生成（本机 6 个模型：`group/dp`、`workbuddy/*`、`xyyapi/gpt-6.2-sol`、`ap/gemini-4-hydrogen`、`github-copilot/gemini-4-hydrogen`） |
| `gh auth login`（`gh auth status` 能看到账号） | 「代码审查」退化成错误态；这一页是真的走本机 `gh`，没有回放兜底 |
| Node.js ≥ 22 | 回放后端起不来（`node:test` fixture 与 ESM 也依赖该版本） |
| openssl 可执行文件（PATH / Git for Windows / OpenSSL-Win64） | 首次开启失败，拿不到 8000 的本地证书 |
| Codex 桌面端在 9229 上开 CDP | 接管与热重载不生效；本机实测版本 26.1123.13983 |

还有两条容易被误解：

- **侧栏里的账号内容不是你自己的。** `auth.json` 是虚拟登录，插件市场、资料库、GPTs、健康、地图这些页读的是本仓库里录制的回放数据（录制自开发机账号），不是新用户的 ChatGPT 历史。聊天与代码审查例外：前者走 magpie 真实模型，后者走本机 `gh` 的真实登录。
- **插件目录不能搬。** 两个计划任务（`codex-toolbox-compat`、`codex-toolbox-ui`）直接指向该文件夹，移动或删除后后台服务即断。

### 代理与 VPN

不同机器的代理环境差别很大，插件目前是这样处理的：

- **回环不走代理**：开启时会把 `localhost`、`127.0.0.1`、`::1` 追加进 `HKCU\Environment` 的 `NO_PROXY`，因为 Codex 要连 `https://localhost:8000`、模型要走 `127.0.0.1:3425`。**只追加、不覆盖**：用户原有的条目（例如 `192.168.124.17,.local,.65535.space`）原样保留，重复项按大小写不敏感去重；关闭时按备份里的原值还原。
- **代码审查走本机 `gh`，默认直连**：`lib/github-tools.mjs` 会清掉 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 并设 `NO_PROXY=*`（代理对 `api.github.com` 握手不稳时重试 3 次）。要让 `gh` 走代理，设环境变量 `CODEX_TOOLBOX_GH_PROXY=http://host:port`。
- **不做的事**：`magpie` 自己的上行代理由 magpie 配置决定，插件不接管；TLS 拦截型代理（企业 MITM）会同时换掉证书链，插件的自签证书靠 `NODE_EXTRA_CA_CERTS` 生效，这种环境需要自行把代理根证书与该 PEM 一起信任。

## 注入耗时与两处界面修补（2026-12-05 实测）

CDP 9229 上实测「点注入」一轮的耗时（`/api/state` 的 `lastTimings` 同时给出每一步毫秒值）：

| 阶段 | 改前 | 改后 |
|---|---|---|
| 开（注入） | ~7.6s；关后再开（需重生成证书）~2.9s | **~0.7~1.0s** |
| 关（停止注入） | ~15.5s | **~1.0s** |

耗时点与改法：

- `lib/launch-env.mjs` 的 `broadcastEnvironmentChange` 原来用 `execFileSync` 现场 `Add-Type` 编译 C# 再 `SendMessageTimeout`，单次 3~5s，是最大瓶颈。改成后台分离进程、不阻塞（广播晚几百毫秒完成不影响结果，Codex 本来要重启才读新变量）。开：`launch env` 4793ms → ~150ms。
- `lib/chatgpt-compat.mjs` 的 `portOwner` 原来用 PowerShell 的 `Get-NetTCPConnection + Get-CimInstance`，单次约 3.2s，且在 `stopDaemon` 里被轮询多次；改用 `netstat -ano`（~30ms）+ `tasklist`（~100ms）。`stopDaemon` 也不再先干等 5s 再等 5s：发现 8000 占用者是本插件的 `compat-daemon` 就立刻结束；端口换成 magpie 重新拉起的新 pid 即视为成功、立即返回。关：`daemon` 12580ms → ~400ms。
- `lib/cert.mjs` 的 `revokeCertificate` 关闭时只撤销信任、清掉「已安装」标记，保留密钥/证书文件，重新开启直接复用，省掉 openssl 重生成（证书此时已不受信任，留文件无信任风险）。开：`certificate` 2056ms → ~76ms。
- `lib/takeover.mjs` 的 `reload()` 加去重与并发闸（1.2s 内重复调用只算一次），避免同一次操作里连刷两下；`addScriptToEvaluateOnNewDocument` 是会话级的，每次 attach（掉线重连 / stop→start 后都是新会话）必须重新注册，否则整页加载不会跑解锁脚本——同一会话内 tick 不会重复 attach，故不会叠加注入。开启/关闭各只刷新一次（关闭那次用于清掉解锁脚本对 DOM 的改动）。

**侧栏「项目行」按钮重叠**是 Codex 客户端自身的布局缺陷，不是本插件注入的样式：项目行右侧悬停动作条用 `width: var(--sidebar-row-menu-width, 0px)` 折叠，里面两个各 20px 的按钮（`…` 项目操作 + `新聊天`）只隔 6px gap，折叠到 0 宽时两个按钮盒子落在同一 x、互相重叠 14px（实测 x=332 与 x=338，每行如此）。插件的解锁脚本会注入一条极小样式 `#codex-toolbox-sidebar-fix`：`[data-app-action-sidebar-project-row]{--sidebar-row-menu-width:max-content !important}`，折叠态按内容宽度排布，两按钮永不重叠，`opacity` 显隐语义不变（实测重叠 14px → 0px）。证据：`qa/evi-unhovered.png`（修前叠）、`qa/evi-fixed-unhovered.png` / `qa/evi-fixed-hovered.png`（修后）。同一现象在关掉皮肤 / 任务仪表盘、`unlock` 停止后仍按原样出现，说明与本插件注入无关，故作为客户端缺陷的规避补丁随「注入」开关生效。

**侧栏项目行「叠字」残影：上一条宽度补丁的副作用，已修。** 客户端给每个侧栏项目行加了 `content-visibility:auto` + `contain-intrinsic-block-size:auto 30px`。上面那条 `--sidebar-row-menu-width:max-content` 的宽度补丁若在**页面首帧之后**才生效（`takeover` 对已渲染的当前文档直接 `Runtime.evaluate` 解锁脚本，就是这种情况），等于对一个 `content-visibility:auto` 的行「首帧后再改宽度」——只重排、不整块重绘，行内文字会留一层**双重绘制残影**：不动时看着像叠字/字体重影，**鼠标移上去触发一次 hover 重绘就消失了**（`Page.captureScreenshot` 每次都会重绘，所以截图永远截不到，只有真机肉眼能看见）。只有项目行会中招，因为宽度补丁只命中 `[data-app-action-sidebar-project-row]`，导航项不中招。修法：`#codex-toolbox-sidebar-fix` 里给该行补 `content-visibility:visible !important; contain-intrinsic-block-size:auto !important;`（行数很少，关掉惰性渲染开销可忽略），并在注入时对各项目行做一次强制重绘清掉已画出的残影。实测：改后 `content-visibility` 由 `auto` → `visible`，行宽仍 272px、两按钮仍分离，布局不变。生效需重启 Codex（让 `takeover` 重新 attach、读到新 `unlock.js`）。

**「选好项目后，文件夹图标和 × 清除按钮叠在一起」是解锁脚本点亮了隐藏控件。** 输入框里的项目选择器用一个 `ClearableSelectorTriggerClearButton`（`aria-label="不在项目中工作"`）当「× 清除」，客户端用「`pointer-events:none` + `opacity:0`」把它按状态藏起来，只在 hover 时露头。`unlockDom()` 以前对所有 `pointer-events:none` 的按钮强设 `opacity:1` 并标 `data-codex-unlocked`，等于把藏起来的 × 点亮 —— 它和同一位置的文件夹图标（× x≈499、文件夹 x≈502）叠在一起，看起来就是「文件夹图标和叉掉的按钮重叠」，且只在注入后出现。修法：`unlockDom()` 增加 `hiddenByState(node)`，自/祖级只要有一层 `display:none` / `visibility:hidden` / `opacity:0` 就不解锁，只解锁真正可见、被 `pointer-events:none` 挡住的控件；`disabled` / `aria-disabled` 的解除逻辑不变（实测 `data-codex-unlocked` 39→0、`unblocked` 仍 44，× 清除按钮恢复 `opacity:0/pointer-events:none`，与文件夹图标重叠 0px）。该修复随「注入」开关生效，需重新注入或重启 Codex 载入新 `unlock.js`。

## 测试

`npm run check`
`npm test`

`curl "http://127.0.0.1:4399/api/state?token=<页面上的 token>"`

返回的 `takeover` / `compat` / `virtualAuth` / `launchEnv` / `certificate` / `uiService` / `hosts` / `busy` / `busyError` / `lastTimings` 给出进度与状态。`lastTimings` 是最近一次「开 / 关」每一步的毫秒耗时。

## 已知限制

- 设置页写入已实测可落盘：把「输出详细程度」改成「中」后 `~/.codex/config.toml` 出现 `model_verbosity = "medium"`，改回「模型默认」后该行消失。Ctrl+, 打开设置时好时坏（多次尝试才成功一次）。
- 兼容服务只监听 `127.0.0.1` 与 `::1`；Codex 仍通过 `https://localhost:8000` 访问。
- 关开关后要重启 Codex 才生效（见上面「关」）。开启也一样：Codex 的 app-server 进程只在启动时读 `auth.json` 和环境变量，不重启就还用旧账号状态，表现为「插件显示开着、账号页却报『账户身份验证不可用』」。
- 假后端的应答改动（录制补齐、模板兜底、权限改写）也要重启 Codex 才生效：statsig 的功能开关包、资料库目录都是客户端启动时拉一次。
- 面板端口取自 `package.json` 的 `magpie.options.port`，`page/boot.js` 里的跳转地址仍写死 4399，改端口要一起改。
- 面板端口（4399）不是模型网关。Codex 的 `openai_base_url` 如果还指着 4399（magpie 网关换端口前留下的旧值，或测试误写），`POST /v1/responses` 会落到本插件的静态路径兜底并返回 `403 {"error":"forbidden"}`；开启注入时现在会直接拒绝把网关写成面板端口。
- 旧版本内置的那张 localhost 证书私钥留在初始提交 `0885784` 里，等于已公开；插件每次开启都会把该指纹从根存储和个人存储删掉，但仓库历史没有重写（不改历史是本仓库的规矩）。
- 解锁只能到「客户端允许请求」这一层：真正的功能还取决于 Codex 客户端自己的服务端校验，插件改不了 `app.asar`（WindowsApps 目录只读）。codex++ 能全解锁，是因为它带了完整得多的接口录制集，而不是因为证书更全。
- 「代码审查」现在真的接 GitHub：侧边栏列出你名下真实的 PR（我创建的 / 待我审查 / 需要我的团队审查），点开能看到标题、作者、时间、分支、diff 统计、标签和正文。依赖本机已登录的 `gh`（`gh auth status` 能看到账号），没登录或 GitHub 不通时这一页会退回错误态。没有结果的搜索组仍会在「我创建的」末尾多画一行「无法加载 Pull Request」+「展开显示」。已做三组对照：四次 `gh-pr-search`（我创建的 / 待我审查 / 需要我的团队审查 / 指派给我）全部 200 且 `status:"success"`；把「指派给我」这一路分别改成返回真实条目、返回 `status:"error"`、保持空 `entries`，这一行数量始终是 1，与我们的应答无关；点「展开显示」会重新拉取但行仍在。这是该客户端版本固定画在分组末尾的占位行，不影响真实 PR 的列表与详情。
- PR 详情的「更改」标签要能画出文件树，靠的是客户端把 PR 的 head 仓库映射到本机环境。这需要 `/wham/github/operations/account` 回的 `account.hostId`：缺这个字段客户端会拿 `undefined` 去解析 `environment-git:hosted:` 前缀，抛 `TypeError: Cannot read properties of undefined (reading 'startsWith')` 并显示「标签页内容无法显示」。补上 `hostId: "local"` 后「更改」正常列出文件与增删行数（实测 index.json +5/-4、scripts/tokenlens-for-codex.js +506/-97）。
- 设置页的写入是实打实的：把「输出详细程度」从「模型默认」改成「中」，`~/.codex/config.toml` 立即出现 `model_verbosity = "medium"`；改回「模型默认」后这行消失，配置复原。说明开关注入不会挡住 Codex 自己的设置写入。
- 插件页「添加」不是原生文件框，而是菜单（创建插件 / 添加插件市场 / 上传插件压缩包 / 添加自定义 MCP 服务器）。实测「添加插件市场」弹出带「来源 / Git 引用 / 稀疏路径」的对话框，「上传插件压缩包」弹出「创建插件」对话框（拖放区、仅 `.tar.gz`/`.tgz`/`.zip`、上限 780 MB、取消 / 添加插件）。
- 资料库「添加」弹出「上传参考图」对话框（分类：我 / 宠物 / 朋友 / 空间 / 其他，取消 / 保存），文件选择接受 `image/jpeg,image/png,image/gif,image/webp`。勾选框走本地校验，不需要真后端对象。
- 「健康」仍要一个已连接的健康数据源，假后端给不了；入口已按不可用隐藏。
- 定时任务页的「推荐任务」卡片：点击后不再弹「无法启动此推荐任务」（原先 `/backend-api/tpp/models/` 回 `{}`，客户端取 `options` 失败）。但任务并未真正创建：点卡片零请求、零异常、页面无变化，因为它走的是 ChatGPT 网页会话提交（`/backend-api/conversation` + SSE），而 magpie 只提供 OpenAI 兼容的 `/v1/*` 与 Codex 的 `/backend-api/codex/*`（其 404 消息自述：`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1/systemone`、`/v1/images/*`、`/v1/videos`、`/v1/embeddings`、`/v1/rerank`、`/v1/decisions`、`/v1/audio/*`、`/v1/realtime`、`/v1beta/models/*`、`/v1beta/interactions`），没有 ChatGPT 网页会话接口。`POST /v1/responses` 实测 200 且落到真实模型，说明模型链路本身是通的。
- 「地图」能进入并画出画布，但瓦片和「提示建议」都依赖宿主注入的 Mapbox 凭证：客户端代码里有 `throw Error("Mapbox access is not configured by this host.")`，token 取自宿主全局 `__OAI_MAPBOX_PUBLIC_ACCESS_TOKEN__`；定位权限实测已 granted，页面仍无任何地图数据请求，一直停在「正在加载提示建议」。这属于桌面宿主注入点，不是回放后端能补的。
- 「探索」是弹层，列出 项目 / 地图 / GPT / 代码审查。其中「GPT」页原本整页崩成「ChatGPT 遇到了问题」：`/public-api/gizmos/discovery` 与 `/discovery/mine` 回 `{}`，客户端读 `cuts.filter` 抛 `TypeError`。现在两处都回 `{cuts:[], workspace_filtered:false, list:{items:[],cursor:null}}`，页面正常显示「暂无任何可用的 GPT」。
- 「图像」页正常列出模板分类（海报 / 室内设计 / 徽标 / 插画 …）与「我的图像」；真正的出图要 ChatGPT 的图像任务，假后端回放的是录制结果，不会产出新图。
- 资料库目前只落本地文件夹，没有真正的文件上传与内容读写；上传链路走的是 ChatGPT 的存储，录制的账号没有对应对象。


## 审计修复（2026-12-05）

一轮全仓审计后落地的行为变更，都经过实机验收：

- **端口跟随 magpie**：\start()\ 用 \esolvePort(options)\（选项优先、非法回落），\page/boot.js\ 读 \magpie.options.get().port\ 并支持 \magpie.service\ 转发；不再写死 4399。
- **面板独立进程 + 卸载自退**：\server()\ 只保证面板进程存在、立刻返回（在插件宿主里 bind 端口或做同步慢活会让宿主每 5~8 秒重启一次）；面板进程每 10 秒读 \plugins.json\，插件被卸载就关服务、删任务、退出（实测 6 秒释放端口、零残留）。
- **daemon 真健康**：\compat.running\ 现在是「心跳 && 8000 端口占用者是我们」，\/api/state.compat\ 增加 \listening\。
- **配置还原单源真值**：\patchCodexConfig\ 与 \MANAGED_*\ 共用一张表；内联表比对先归一化，Codex 重写 config.toml 后仍能还原干净。
- **环境变量备份不丢**：\clearLaunchEnv()\ 有任一 \eg\ 还原失败就抛错并保留 \codex-toolbox-env.json\。
- **跨站防护**：\/api/inject\ 等接口对无 token 的 \Sec-Fetch-Site: cross-site\ 请求 403（面板仍是无 JS 的 \<a>\ 开关）；用户点开关经 magpie 转发虽被标 cross-site，但带面板 token，放行由 token 校验负责，页面不再变成裸 JSON。
- **仓库瘦身**：\qa/\ 只保留文档引用的验收证据（115 个 501 KB → 6 个 67 KB）。

## 审计修复（2026-12-08）

一轮全仓审计后落地的行为变更，`npm run check` 通过、`npm test` 88/88 通过：

- **守护进程判定不再误杀**：守护进程把自身 PID 写进心跳文件（`codex-toolbox-compat.heartbeat`，格式 `{at,pid}`）；`netstat` 拿端口 PID 与心跳 PID 一致即认作自家 daemon，不一致或旧心跳才回落到 CIM 读命令行（含 `compat-daemon.mjs`）。原来只拿 `tasklist` 的镜像名 `node.exe`，任何 Node 服务都会被 `stopDaemon` 杀掉。命令行兜底每次要启 PowerShell（~2s），热路径走 PID 比对后 `/api/state` 从 ~2.7s 回到 ~70ms。
- **MCP 工具调用不再阻塞**：`github.*` 工具实现全部改为 `ghAsync`，HTTP 的 `tools/call` 走 `mcpReplyAsync`；原来的 `execFileSync` 会堵住单线程后端最多 90 秒。`toolGetPrStatuses` 的多次查询改为并发。
- **请求体一次解码**：POST body 先收 Buffer，`end` 里 `Buffer.concat(...).toString("utf8")`，修掉跨分块中文变替换字符；超过 1 MB 回 413。
- **证书轮换撤销旧指纹**：证书过期后生成新证书时，同时从根/个人存储删掉旧指纹，不再逐年累积自签根证书。
- **面板重启不刷页面**：启动时若开关已是开启且配置已注入，只重新 attach 接管，不重写 config、不 `Page.reload`，不再清掉用户正在输入的内容。
- **GitHub 主机白名单**：`github.download_user_content` 与 `github.fetch` 一样只接受 `https://api.github.com/`，并补了回归测试。
- **降低轮询开销**：git 徽标间隔 5s → 15s；解锁脚本的全 fiber 遍历改为首轮和每三轮一次（DOM 突变仍即时处理）。
- **原子写合并**：`config` / `virtual-auth` / `tls-bundle` 三份临时文件加重命名助手合并为 `lib/atomic.mjs`；`CLAUDE.md` / `GEMINI.md` 恢复为指向 `AGENTS.md` 的符号链接。
