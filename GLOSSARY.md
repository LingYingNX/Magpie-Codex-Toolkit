# Glossary

**compatibility response resolver** — `lib/compat-resolver.mjs` 中的 `resolveResponse` / `resolveSync`，按固定来源顺序（GitHub → 专用路由 → 录制 → 模板 → library → conversation → 形状目录 → 合成）把 `/backend-api/*` 请求映射为 `{status, body, source}`，并在同一处套用 entitlement 改写策略。

**注入生命周期** — 从申请开启或关闭注入，到完成状态转换、启动恢复或失败补偿的全过程；涵盖注入所需的本地配置和运行状态。

**守护进程生命周期** — 本地兼容后端从启动、身份确认、健康运行到停止的全过程。正常运行要求有效心跳与本插件守护进程所拥有的监听端口同时成立。

**面板开关调度** — 对注入、皮肤、任务仪表盘和 Codex 斜杠技能四个开关的用户期望状态、实际运行状态、操作互斥和失败反馈进行协调的过程。

**宿主进程托管** — 对皮肤、任务仪表盘和 Codex 斜杠技能的后台宿主进行启动、监管、自动恢复和关闭的过程；各宿主保有其功能就绪和卸载确认语义。

**CDP 会话生命周期** — 对 Codex 页面接管会话进行连接、载荷注册、就绪确认、断线恢复及停止的全过程，包含当前会话的执行结果和刷新协调。

**动态壁纸模块边界（dynamic wallpaper context）** — 独立于静态皮肤的动态壁纸状态、目录扫描、宿主进程与渲染层：`hosts/dynamic-wallpaper/*` 和 `hosts/skin/dynamic-wallpaper.js`，仅持久化到 `codexSkin.dynamic.v1`，通过 `html.codex-dyn-on` 与静态壁纸互斥显示但保留静态配置。

**可嵌入壁纸目录（embeddable wallpaper catalog）** — 扫描 Wallpaper Engine `project.json` 后仅保留可直接内嵌渲染的 `video`（mp4/webm）与 `web`（html）两类项目；`scene`、`preset` 及入口缺失项目不计入列表只计入跳过数。

**虚拟资源映射与字节范围流（virtual resource mapping & range streaming）** — 以 `https://we-wallpaper.local/` 作为本地壁纸资源的虚拟源，由动态壁纸宿主通过 CDP `Fetch` 域拦截并读取磁盘字节返回（支持 `Range` / `206` / `416` 及路径越界校验），避免本地 HTTP 端口与自签证书。
