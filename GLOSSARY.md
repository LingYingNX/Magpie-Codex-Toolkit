# Glossary

**compatibility response resolver** — `lib/compat-resolver.mjs` 中的 `resolveResponse` / `resolveSync`，按固定来源顺序（GitHub → 专用路由 → 录制 → 模板 → library → conversation → 形状目录 → 合成）把 `/backend-api/*` 请求映射为 `{status, body, source}`，并在同一处套用 entitlement 改写策略。
