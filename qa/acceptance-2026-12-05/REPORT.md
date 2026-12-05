# Codex 工具箱（magpie 注入）验收报告

日期：2026-12-05 · 环境：Codex Desktop 26.1123.13983（资源包 26.1123.92249）· Windows

## 方法

- 真实鼠标事件驱动 Codex 渲染进程（CDP 127.0.0.1:9229），逐项点击、读 DOM、抓后端请求。
- 后端：magpie 网关 3425 + 本插件 HTTPS :8000 回放后端；`~/.codex/config.toml` 为 `model_provider = "magpie"`、`openai_base_url = http://127.0.0.1:3425/backend-api/codex`。
- 每轮改动后 `npm run check` + `npm test`。

## 通过项（实测）

| 能力 | 证据 |
|---|---|
| 新聊天 | 发送「回复 OK」，ChatGPT 回「OK」 |
| 模型选择 | 打开模型菜单，列出 6+ 模型（DP合集 / Hy4 / DeepSeek-V4.1-Flash / 6.2 Sol / Gemini 4 Hydrogen …） |
| 插件搜索 | 搜 GitHub 命中 `GitHub · OpenAI • Triage PRs…`，详情页显示 GitHub 技能 |
| 插件「添加」 | 菜单：创建插件 / 添加插件市场 / 上传插件压缩包 / 添加自定义 MCP 服务器；市场对话框含来源、Git 引用、稀疏路径；压缩包对话框含拖放区、`.tar.gz`/`.tgz`/`.zip`、780 MB 上限 |
| 资料库 | 页面加载、搜索、新建文件夹（API 实测成功）、「添加」弹出上传参考图对话框（accept `image/jpeg,image/png,image/gif,image/webp`） |
| 代码审查 · 列表 | 我创建的 / 待我审查 / 需要我的团队审查，列出真实 PR |
| 代码审查 · 摘要 | 标题、作者、时间、分支、标签、正文、活动、评论全部渲染 |
| 代码审查 · 更改 | 文件列表 `index.json +5/-4`、`scripts/tokenlens-for-codex.js +506/-97`，「筛选文件」可用 |
| 代码审查 · 审查 | 点击弹出审查说明对话框（取消 / 开始审查） |
| GPT 发现页 | 探索 → GPT 正常渲染「暂无任何可用的 GPT」、搜索框、创建 |
| 设置写入 | 「输出详细程度」改「中」→ `model_verbosity = "medium"` 立即写进 config.toml；改回「模型默认」→ 该行消失 |
| MCP | Codex 日志 `available_server_count=6 unavailable_server_count=0 tool_count=142` |
| 图像 / 定时任务 / 项目 | 分别渲染模板分类、任务空状态、11 个项目 |

## 已修缺陷

1. **资料库整页崩**：连接器 link 缺 `scopes`，客户端 `scopes.toSorted()` 抛错 → 补 `scopes: []`。
2. **全局搜索崩**：`/profiles/` 回 `{}` → 补 `{items, has_more, offset, limit}`。
3. **插件搜索串数据**：任何查询都回 Google Drive → 新增 `/ps/plugins/search` 与按目录条目合成的技能。
4. **MCP 每 2 秒重连**：`server/discover` 回 `{}` → 补 `supportedVersions`/`capabilities`/`instructions`；`GET /ps/mcp` 改 405。
5. **健康入口打开即错**：改为 `health_eligibility.sidebar_visible=false` 隐藏。
6. **PR 详情「更改」整页崩**：`POST /wham/github/operations/account` 缺 `account.hostId` → 客户端拿 `undefined` 解析 `environment-git:hosted:` 前缀抛 `TypeError: ...reading 'startsWith'`；补 `hostId: "local"` 后恢复。
7. **PR 详情缺字段**：`initial-detail` 的 metadata 用 PR 原始字段而非 `gh-pr-metadata` 形状、summary 缺 `baseRevision`、无 `gh-pr-mergeability` → 全部补齐；`gh-pr-diff` 改为 `{status, canonical, headRevision, unifiedDiff}`。
8. **GPT 发现页整页崩**：`/public-api/gizmos/discovery` 回 `{}`，客户端读 `cuts.filter` 抛 `TypeError` → 回 `{cuts:[], workspace_filtered:false, list:{items:[],cursor:null}}`。

## 环境限制（非插件缺陷）

- **地图**：页面进入、画布挂载、定位权限 `granted`，但瓦片与「提示建议」依赖宿主注入的 Mapbox 凭证——客户端代码含 `throw Error("Mapbox access is not configured by this host.")`，token 取自宿主全局 `__OAI_MAPBOX_PUBLIC_ACCESS_TOKEN__`。抓包显示无任何地图数据请求，长期停在「正在加载提示建议」。属桌面前端注入点，回放后端无法提供。
- **健康**：需要已连接的健康数据源，回放后端无法提供；入口已隐藏。
- **代码审查空组占位**：列表末尾固定一行「无法加载 Pull Request」+「展开显示」。四种对照都做过：把 `assignee:@me` 一路分别改成返回真实条目 / 返回 `status:"error"` / 保持空 `entries`，再把 `user_review_requested` 一路改成返回真实条目，该行数量恒为 1；四次 `gh-pr-search` 与全部 `wham/github/operations/*` 请求均为 200；React fiber 显示该行由客户端在分组尾部合成。与本后端应答无关，不影响真实 PR 的列表、摘要、更改、审查。

## 复现

```
npm run check
npm test           # 55/55
node qa/round16-acceptance.mjs   # 汇总点击回归
```