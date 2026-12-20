import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { githubCurrentUserAsync, GITHUB_CONNECTOR_ID, githubAccountLinkId, searchPullRequestsAsync, fetchPullRequestMetadata, fetchPullRequest, fetchPullRequestDiff, ghApiJson } from "./github-tools.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPAT = path.join(HERE, "..", "compat");
const ACCOUNT_ID = "acc-local";
const USER_ID = "user-local";
const PLAN = "pro";
const TTL = 365 * 24 * 60 * 60;

// 用户配置目录：环境变量优先，测试用它隔离状态文件
export function configDir() {
  return process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), ".config", "magpie");
}

let recordings = null;
let lastError = null;

export function resolverLastError() {
  return lastError;
}

export function clearResolverLastError() {
  lastError = null;
}

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function signedToken() {
  const header = b64({ alg: "none", typ: "JWT" });
  const payload = b64({
    email: "local@codexplus.invalid",
    name: "Local",
    exp: Math.floor(Date.now() / 1000) + TTL,
    "https://api.openai.com/auth": {
      chatgpt_account_id: ACCOUNT_ID,
      chatgpt_plan_type: PLAN,
      chatgpt_user_id: USER_ID,
      user_id: USER_ID
    }
  });
  return header + "." + payload + ".sig";
}

function tokenReply() {
  const token = signedToken();
  return JSON.stringify({
    access_token: token,
    id_token: token,
    refresh_token: "local-refresh",
    token_type: "Bearer",
    expires_in: TTL
  });
}

function loadRecordings() {
  if (recordings) return recordings;
  try {
    recordings = JSON.parse(fs.readFileSync(path.join(COMPAT, "recordings.json"), "utf8"));
  } catch (error) {
    recordings = {};
    lastError = String(error && error.message || error);
  }
  return recordings;
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

let shapes = null;
let shapeTemplates = null;

function loadShapes() {
  if (shapes) return shapes;
  try {
    shapes = JSON.parse(fs.readFileSync(path.join(COMPAT, "api-shapes.json"), "utf8"));
  } catch {
    shapes = {};
  }
  shapeTemplates = Object.entries(shapes)
    .filter(([template]) => template.includes("{"))
    .map(([template, body]) => ({
      pattern: new RegExp("^" + template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{[a-z_]+\\\}/g, "[^/]+") + "$"),
      body
    }));
  return shapes;
}

function shapeReply(path) {
  const table = loadShapes();
  if (table[path]) return JSON.stringify(table[path]);
  for (const entry of shapeTemplates) {
    if (entry.pattern.test(path)) return JSON.stringify(entry.body);
  }
  return null;
}

const PLUGIN_DETAIL_TEMPLATE = "GET /backend-api/ps/plugins/plugin_connector_1p_ab21a553bfbc81919ea8fd1858e3ffa7";

function catalogEntries() {
  const home = safeParse(loadRecordings()["GET /backend-api/ps/plugins/home"]);
  if (!home || !Array.isArray(home.sections)) return [];
  const entries = [];
  const seen = new Set();
  for (const section of home.sections) {
    for (const plugin of section.plugins || []) {
      if (!plugin.id || seen.has(plugin.id)) continue;
      seen.add(plugin.id);
      entries.push(plugin);
    }
  }
  return entries;
}

function catalogEntry(id) {
  return catalogEntries().find((plugin) => plugin.id === id) || null;
}

// 商店目录里的插件 id，首页推荐位和目录页都要用
function catalogPluginIds() {
  return catalogEntries().map((plugin) => plugin.id);
}

function pluginSlug(name) {
  return String(name || "plugin")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "plugin";
}

function pluginDetail(id) {
  const template = safeParse(loadRecordings()[PLUGIN_DETAIL_TEMPLATE]) || {};
  const entry = catalogEntry(id);
  const detail = { ...template };
  detail.id = id;
  detail.created_at = detail.created_at || "2026-01-01T00:00:00.000000+00:00";
  detail.scope = "GLOBAL";
  detail.workspace_id = null;
  detail.creator_account_user_id = null;
  detail.is_template = false;
  detail.is_template_instance = false;
  detail.discoverability = "LISTED";
  detail.status = "ENABLED";
  detail.installation_policy = "AVAILABLE";
  detail.disabled_reason = null;
  detail.must_show_installation_interstitial = false;
  if (entry) {
    detail.name = entry.display_name;
    detail.canonical_app_id = entry.canonical_app_id;
    detail.connector_id = entry.canonical_app_id;
    detail.share_url = "https://chatgpt.com/plugins/" + pluginSlug(entry.display_name);
  }
  detail.release = pluginRelease(id, entry);
  return detail;
}

// 商店列表里的条目是「摘要」形状，客户端却按完整插件读 release.interface，
// 所以每条摘要都要补一份从录制详情模板长出来的 release。
function pluginRelease(id, entry) {
  const template = safeParse(loadRecordings()[PLUGIN_DETAIL_TEMPLATE]) || {};
  const base = template.release || {};
  const iface = base.interface || {};
  const name = entry ? entry.display_name : base.display_name;
  const slug = pluginSlug(name);
  const googleDrive = /^google drive$/i.test(String(name || ""));
  const shortDescription = entry ? entry.short_description : iface.short_description;
  const baseSkill = Array.isArray(base.skills) && base.skills.length ? base.skills[0] : {};
  const skill = {
    ...baseSkill,
    name: slug,
    description: shortDescription,
    plugin_release_skill_id: "pluginrsk_local_" + String(id).replace(/[^a-zA-Z0-9]/g, "_"),
    interface: {
      ...(baseSkill.interface || {}),
      display_name: name,
      short_description: shortDescription,
      brand_color: null,
      default_prompt: "Use $" + slug + " to " + String(shortDescription || name).replace(/\.$/, "") + ".",
      iconography: null,
      icon_small_url: entry ? entry.icon_url ?? null : null,
      icon_large_url: entry ? entry.icon_url ?? null : null
    }
  };
  const release = {
    ...base,
    id: "pluginrel_local_" + String(id).replace(/[^a-zA-Z0-9]/g, "_"),
    version: base.version || "1.0.0",
    display_name: name,
    description: shortDescription,
    requires_local_executor: entry ? !!entry.requires_local_executor : !!base.requires_local_executor,
    keywords: entry && entry.keywords ? entry.keywords : base.keywords || [],
    bundle_download_url: null,
    app_ids: entry && entry.canonical_app_id ? [entry.canonical_app_id] : base.app_ids || [],
    app_manifest: base.app_manifest ?? null,
    interface: {
      ...iface,
      display_name: name,
      short_description: shortDescription,
      long_description: shortDescription,
      category: iface.category || null,
      capabilities: iface.capabilities || [],
      website_url: googleDrive ? iface.website_url : "https://chatgpt.com/plugins/" + slug,
      privacy_policy_url: googleDrive ? iface.privacy_policy_url : null,
      terms_of_service_url: googleDrive ? iface.terms_of_service_url : null,
      brand_color: googleDrive ? iface.brand_color : null,
      logo_url: entry ? entry.icon_url ?? null : iface.logo_url ?? null,
      logo_url_dark: entry ? entry.icon_url_dark ?? null : iface.logo_url_dark ?? null,
      composer_icon_url: entry ? entry.icon_url ?? null : iface.composer_icon_url ?? null,
      composer_icon_dark_url: entry ? entry.icon_url_dark ?? null : iface.composer_icon_dark_url ?? null,
      default_prompt: googleDrive ? iface.default_prompt ?? null : skill.interface.default_prompt,
      default_prompts: googleDrive ? iface.default_prompts || [] : [skill.interface.default_prompt]
    },
    skills: googleDrive ? base.skills || [] : [skill],
    onboarding_skill_name: null,
    app_templates: base.app_templates || [],
    mcp_servers: base.mcp_servers || []
  };
  return release;
}

function pluginListItem(id, entry) {
  const detail = pluginDetail(id);
  const item = {
    ...detail,
    id,
    name: entry ? entry.display_name : detail.name,
    canonical_app_id: entry ? entry.canonical_app_id : detail.canonical_app_id,
    connector_id: entry ? entry.canonical_app_id : detail.connector_id,
    display_name: entry ? entry.display_name : detail.name,
    short_description: entry ? entry.short_description : null,
    keywords: entry && entry.keywords ? entry.keywords : [],
    icon_url: entry ? entry.icon_url ?? null : null,
    icon_url_dark: entry ? entry.icon_url_dark ?? null : null,
    release: pluginRelease(id, entry)
  };
  return item;
}

// POST /ps/plugins/batch：客户端按 {results:[{requested_plugin_id, plugin}]} 读，
// 少一层 envelope 就会在 flatMap 里抛 "reading 'interface'"。
function pluginBatchReply(body) {
  let ids = [];
  try {
    const request = JSON.parse(body || "{}");
    ids = Array.isArray(request.plugin_ids) ? request.plugin_ids : [];
  } catch {}
  const results = ids.map((id) => ({
    requested_plugin_id: id,
    plugin: pluginListItem(id, catalogEntry(id))
  }));
  return JSON.stringify({ results });
}


function pluginSearchReply(target, method, body) {
  const params = new URLSearchParams(String(target || "").split("?")[1] || "");
  let request = {};
  if (String(method || "").toUpperCase() === "POST") {
    try { request = JSON.parse(body || "{}"); } catch {}
  }
  const query = String(params.get("q") ?? request.q ?? "").trim();
  const ids = new Set(
    (Array.isArray(request.plugin_ids) ? request.plugin_ids : params.getAll("plugin_ids"))
      .map((id) => String(id))
  );
  const limitValue = Number(params.get("limit") ?? request.limit ?? 50);
  const limit = Number.isFinite(limitValue) ? Math.max(1, Math.min(200, Math.round(limitValue))) : 50;
  const needle = query.toLowerCase();
  const entries = catalogEntries().filter((entry) => {
    if (ids.size) return ids.has(entry.id);
    if (!needle) return true;
    return [entry.display_name, entry.short_description, ...(entry.keywords || [])]
      .some((value) => String(value || "").toLowerCase().includes(needle));
  });
  return JSON.stringify({
    plugins: entries.slice(0, limit).map((entry) => pluginListItem(entry.id, entry)),
    pagination: { next_page_token: null }
  });
}

function pluginReply(p) {
  const canonical = p.match(/^\/backend-api\/ps\/plugins\/canonical-app\/(.+)$/);
  if (canonical) return JSON.stringify({ plugin: pluginDetail(decodeURIComponent(canonical[1])) });
  const detail = p.match(/^\/backend-api\/ps\/plugins\/(?!home$|list$|installed$|batch$|canonical-app\/)([^/]+)$/);
  if (detail) return JSON.stringify(pluginDetail(decodeURIComponent(detail[1])));
  const connector = p.match(/^\/backend-api\/aip\/connectors\/(connector_.+)$/);
  if (connector) {
    const id = decodeURIComponent(connector[1]);
    const entry = catalogEntry(id) || catalogEntry("plugin_" + id);
    const body = { id, name: entry ? entry.display_name : id, status: "ENABLED", installation_policy: "AVAILABLE", disabled_reason: null };
    return JSON.stringify(body);
  }
  const accountCheck = p.match(/^\/backend-api\/accounts\/([^/]+)\/check$/);
  if (accountCheck) {
    const recorded = loadRecordings()["GET /backend-api/accounts/check/v4-2023-04-27"];
    if (recorded) return recorded;
  }
  return null;
}

const LIBRARY_SHAPES = {
  "/files/library/nodes": '{"items":[],"cursor":null}',
  "/files/library/favorites": '{"items":[],"cursor":null}',
  "/files/library/reference-images": '{"items":[],"cursor":null}',
  "/files/library/mounted/capabilities": '{"error":null,"data":{"providers":{}}}'
};

// 客户端直接读这些字段，形状不对就会在渲染期抛错
const HAND_WRITTEN_SHAPES = {
  "/hazelnuts": '{"hazelnuts":[]}',
  "/local/home": '{"restaurants":[],"gyms":[],"stores":[],"events":[],"items":[],"pagination":{"cursor":null}}',
  "/local/restaurants": '{"restaurants":[],"items":[],"pagination":{"cursor":null}}',
  "/maps": '{"places":[],"items":[],"pagination":{"cursor":null}}'
};

// 工作空间设置（accounts/<id>/settings）是 Codex 的「工作空间策略」闸门的数据源：
// 客户端 accounts/settings 查询取回后直接读 `data.beta_settings["workspace_policy"]`
// （没有可选链），并给聊天框挂上 workspacePolicy.loadError toast
// 「无法加载工作空间设置 / 请重试以继续聊天」。以前这里没有形状、落到通用兜底 `{}`，
// 于是 `beta_settings` 是 undefined：查询要么解析失败、要么在首次取数后的
// refetch 里变成 pending，闸门判定 error，聊天被这个 toast 挡住。
// 这里给出客户端会读的全部容器；不写 workspace_policy 键 = 没有待确认策略，
// 闸门判定 hidden，聊天恢复。wham_access/wham_local_access 置真，避免把
// 工作空间版的云端 Codex 误关掉。
function accountSettingsReply() {
  return JSON.stringify({
    beta_settings: { wham_access: true, wham_local_access: true },
    beta_settings_str: {},
    permissions: [],
    flags: {},
    settings: {},
    announcements: {},
    eligible_announcements: [],
    eligible_announcement_strings: {},
    persistent_announcements: [],
    available_options: {},
    admin_work_local_enabled: false,
    admin_work_mode_enabled: false
  });
}

function libraryFile() {
  return path.join(configDir(), "codex-toolbox-library.json");
}

let directories = null;

function loadDirectories() {
  if (directories) return directories;
  try {
    directories = JSON.parse(fs.readFileSync(libraryFile(), "utf8"));
    if (!Array.isArray(directories)) directories = [];
  } catch {
    directories = [];
  }
  return directories;
}

function saveDirectories() {
  try {
    const file = libraryFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(directories, null, 2) + "\n", "utf8");
  } catch {}
}

// 客户端把 browse 的每条记录当原始库记录读：id / file_name / directory_id /
// last_used_at / page_metadata，再自己补出 kind:"file"。我们之前回的是
// {node:{...}}，于是 name 变成 undefined、id 被埋进 node.node，渲染期直接抛错。
function libraryRecord(entry) {
  return {
    id: entry.id,
    file_name: entry.name,
    directory_id: entry.parent_directory_id ?? null,
    kind: "file",
    access_kind: entry.access_kind || "owned",
    library_artifact_type: null,
    library_file_category: null,
    mime_type: entry.mime_type || null,
    page_metadata: null,
    site_metadata: null,
    saved_entity: null,
    is_shared: false,
    provider: "native",
    last_used_at: entry.created_at || new Date().toISOString(),
    updated_at: entry.updated_at || entry.created_at || new Date().toISOString(),
    created_at: entry.created_at || new Date().toISOString(),
    trashed_at: null
  };
}

function libraryNode(entry) {
  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind || "file",
    state: "ready",
    access_kind: "owned",
    is_root: false,
    direct_share_id: null,
    shared_by: null,
    parent_directory_id: entry.parent_directory_id ?? null,
    created_at: entry.created_at || new Date().toISOString(),
    updated_at: entry.updated_at || entry.created_at || new Date().toISOString(),
    mime_type: entry.mime_type || null,
    file_size_bytes: 0,
    library_file_category: null,
    library_artifact_type: null,
    page_metadata: null,
    trashed_at: null
  };
}

// GitHub 连接：客户端的 zod 是扁平的 {hostname, connectorId, accountLinkId}，
// 不是嵌套在 connection 里（嵌套的话它会整个解析失败，页面就一直停在错误态）。
// 这两个 id 必须和 MCP 工具 _meta 里的一致，客户端就是靠它们对上的。
// 连接记录里的账号名要真，它是界面显示的用户。
async function githubConnectionAsync() {
  let user = { login: "", avatar_url: null };
  try {
    user = await githubCurrentUserAsync();
  } catch {}
  if (!user.login) return [];
  const connectorId = GITHUB_CONNECTOR_ID;
  const accountLinkId = githubAccountLinkId();
  return [{
    hostname: "github.com",
    hostId: "local",
    login: user.login,
    avatar_url: user.avatar_url,
    // 平铺一份（客户端的 githubConnection 设置 schema 是平的）
    connectorId,
    accountLinkId,
    // 再嵌一份（客户端读 connections 时用的是 item.connection.connectorId）
    connection: { connectorId, accountLinkId }
  }];
}

// 客户端判定「GitHub 连接器已连上」的依据：
//   link.connector_id === 官方 GitHub 连接器 id
//   link.id 非空（这个 id 就是 accountLinkId）
//   link.auth_status !== "REAUTH_REQUIRED"，且要拿到 "ACTIVE" 才算 ready
//   link.unavailable_reason 为空、connector_status 不是 DISABLED_BY_ADMIN
async function githubConnectorLinkAsync() {
  let user = { login: "", avatar_url: null };
  try {
    user = await githubCurrentUserAsync();
  } catch {}
  const accountLinkId = githubAccountLinkId();
  return {
    id: accountLinkId,
    connector_id: GITHUB_CONNECTOR_ID,
    auth_status: "ACTIVE",
    connector_status: "ENABLED",
    unavailable_reason: null,
    service: "github",
    name: user.login ? `${user.login} · GitHub` : "GitHub",
    login: user.login,
    avatar_url: user.avatar_url,
    owner_profile_name: user.login,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    enabled: true,
    link_id: accountLinkId,
    link_params: {},
    policy_info: null,
    scopes: []
  };
}

// /wham/github/operations/account -> {currentUser:{status:"success", account:{hostname, login, connection}}}
// 客户端的 code review 环境解析要 account.hostId；缺了它会拿 undefined 去
// `environment-git:hosted:` 前缀解析，"更改"标签直接 TypeError。
export function githubAccountShape(user, connection) {
  return {
    hostname: "github.com",
    hostId: "local",
    login: user.login,
    avatar_url: user.avatar_url,
    connection: connection || {
      connectorId: GITHUB_CONNECTOR_ID,
      accountLinkId: githubAccountLinkId()
    }
  };
}

async function githubAccountReplyAsync(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const connection = (request && request.connection) || null;
  let user;
  try {
    user = await githubCurrentUserAsync();
  } catch (error) {
    return JSON.stringify({
      currentUser: { status: "error", error: String((error && error.message) || error) }
    });
  }
  return JSON.stringify({
    currentUser: {
      status: "success",
      account: githubAccountShape(user, connection)
    }
  });
}

// 代码审查侧边栏的 PR 列表。客户端用的是无限分页查询：
//   请求 {account, search:{lifecycle, relationship, repository, text, rawQuery?, sort, cursor}}
//   响应一页 {status, items:[{pullRequest,title,updatedAt,state,isDraft,author}],
//             nextCursor, paginationIncomplete, failedRelationships}
async function githubSearchPullRequestsAsync(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const account = request.account || {};
  const search = request.search || {};
  try {
    const result = await searchPullRequestsAsync({
      login: String(account.login || ""),
      filters: search,
      pageSize: search.pageSize || 50
    });
    return JSON.stringify({
      status: "success",
      items: result.entries,
      nextCursor: null,
      paginationIncomplete: false,
      failedRelationships: [],
      totalCount: result.totalCount
    });
  } catch (error) {
    return JSON.stringify({
      status: "error",
      items: [],
      nextCursor: null,
      paginationIncomplete: false,
      failedRelationships: [],
      error: String((error && error.message) || error)
    });
  }
}

// 代码审查页自己的搜索框用的形状。
// 客户端把响应放进无限分页的 pages[] 里，再由 select 映射：
// 有的地方读 entries，有的地方读 items，所以两种键都给同一份数组。
async function githubPrSearchReplyAsync(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const account = request.account || {};
  const filters = request.filters || {};
  try {
    const result = await searchPullRequestsAsync({
      login: String(account.login || ""),
      filters,
      pageSize: request.pageSize || 20
    });
    return JSON.stringify({
      status: "success",
      entries: result.entries,
      items: result.entries,
      isPartial: false,
      totalCount: result.totalCount,
      nextCursor: null,
      paginationIncomplete: false,
      failedRelationships: [],
      cursor: null
    });
  } catch (error) {
    return JSON.stringify({
      status: "error",
      entries: [],
      items: [],
      isPartial: false,
      nextCursor: null,
      paginationIncomplete: false,
      failedRelationships: [],
      error: String((error && error.message) || error)
    });
  }
}


// 代码审查侧边栏的搜索。
// 客户端把多个搜索合并成一次请求：POST /wham/github/operations/searches
//   请求 {account, searches:[{filters, pageSize, cursor}]}
//   响应是一个数组，每个搜索一个元素；元素里有 pages[].items[]，
//   item 需要 url / pullRequest / title / updatedAt / state / isDraft / author*
async function githubSearchesReplyAsync(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const account = request.account || {};
  const searches = Array.isArray(request.searches) ? request.searches : [];
  const results = [];
  for (const search of searches) {
    const filters = (search && search.filters) || {};
    try {
      const found = await searchPullRequestsAsync({
        login: String(account.login || ""),
        filters,
        pageSize: (search && search.pageSize) || 20
      });
      const items = found.entries.map((entry) => ({
        url: entry.url || "",
        pullRequest: entry.pullRequest,
        title: entry.title,
        updatedAt: entry.updatedAt,
        state: entry.state,
        isDraft: entry.isDraft,
        headRevision: entry.headRevision,
        baseRevision: entry.baseRevision,
        authorLogin: entry.authorLogin,
        authorName: entry.authorLogin,
        authorAvatarUrl: entry.authorAvatarUrl
      }));
      const page = {
        items,
        hasNextPage: false,
        endCursor: null,
        retryRequired: false,
        deltaFilterUnsupported: false
      };
      results.push({ pages: [page], pageParams: [null], items, hasNextPage: false, endCursor: null });
    } catch (error) {
      results.push({
        error: String((error && error.message) || error),
        pages: [],
        pageParams: []
      });
    }
  }
  return JSON.stringify(results);
}

// 每个 PR 的状态 / 草稿 / 更新时间 / 评审结论。
// 客户端按 p0、p1… 的顺序取，和请求里的 pullRequests 一一对应。
async function githubReviewMetadataReplyAsync(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const pullRequests = Array.isArray(request.pullRequests) ? request.pullRequests : [];
  const data = {};
  try {
    const list = await fetchPullRequestMetadata(pullRequests);
    pullRequests.forEach((pr, index) => {
      const info = list.find((item) => item
        && item.number === Number(pr.number)
        && item.owner === String(pr.owner || ""));
      if (!info) return;
      data["p" + index] = {
        pullRequest: {
          state: info.state,
          isDraft: info.isDraft,
          updatedAt: info.updatedAt,
          reviewDecision: info.reviewDecision
        }
      };
    });
  } catch {}
  return JSON.stringify({ data });
}

// 每个 PR 的状态摘要：代码审查页用它显示「打开 / 关闭 / 草稿」和 CI 状态。
// 客户端一次问多个，响应是数组，顺序和请求里的 pullRequests 一致。
async function githubSummariesReplyAsync(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const pullRequests = Array.isArray(request.pullRequests) ? request.pullRequests : [];
  const summaries = [];
  for (const pr of pullRequests) {
    const owner = String(pr.owner || "");
    const repository = String(pr.repository || "");
    const number = Number(pr.number);
    if (!owner || !repository || !Number.isFinite(number)) {
      summaries.push({ status: "not-found" });
      continue;
    }
    try {
      const info = await fetchPullRequest(owner, repository, number);
      summaries.push(info ? prSummaryShape(info) : { status: "not-found" });
    } catch {
      summaries.push({ status: "not-found" });
    }
  }
  return JSON.stringify(summaries);
}

// 打开一个 PR 时的首屏数据：metadata / body / summary 三份。
// 客户端要求三者都是 status:"success"，且 summary 带 headRevision，否则显示「无法加载」。
async function githubInitialDetailReplyAsync(body) {
  // 客户端拿到 initial-detail 后会把它拆进 gh-pr-metadata / gh-pr-body /
  // gh-pr-summary 三个查询缓存；三份都必须用各自的 schema，不能混 PR 原始字段。
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const pullRequest = request.pullRequest || request.request && request.request.pullRequest || {};
  const owner = String(pullRequest.owner || "");
  const repository = String(pullRequest.repository || "");
  const number = Number(pullRequest.number);
  if (!owner || !repository || !Number.isFinite(number)) {
    return JSON.stringify({
      metadata: { status: "not-found" },
      body: { status: "not-found" },
      summary: { status: "not-found" }
    });
  }
  let pr = null;
  try {
    pr = await fetchPullRequest(owner, repository, number);
  } catch {}
  if (!pr) {
    return JSON.stringify({
      metadata: { status: "not-found" },
      body: { status: "not-found" },
      summary: { status: "not-found" }
    });
  }
  const head = pr.head || {};
  const base = pr.base || {};
  const user = pr.user || {};
  const state = String(pr.state || "").toLowerCase();
  // 客户端把 initial-detail.metadata 直接塞进 gh-pr-metadata 查询缓存，
  // 所以它必须是 gh-pr-metadata 的形状，而不是 PR 原始字段。
  const metadata = {
    status: "success",
    reactions: [],
    viewerCanReact: false,
    additions: Number(pr.additions || 0),
    deletions: Number(pr.deletions || 0),
    changedFiles: Number(pr.changed_files || 0),
    headRevision: String(head.sha || ""),
    createdAt: pr.created_at == null ? null : String(pr.created_at),
    authorLogin: user.login == null ? null : String(user.login),
    authorAvatarUrl: user.avatar_url == null ? null : String(user.avatar_url),
    isAuthor: null,
    isAutoMergeEnabled: Boolean(pr.auto_merge && pr.auto_merge.enabled_by && pr.auto_merge.enabled_by[0]),
    allowedMergeMethods: ["merge", "squash"]
  };
  const summary = {
    ...prSummaryShape(pr),
    // 客户端拿 headRepository 匹配 diff 源；这里给 PR 所在仓库（base），
    // fork 的 head 仓库会让它误判成不匹配。
    headRepository: { host: "github.com", owner, repo: repository },
    number: Number(pr.number),
    repo: `${owner}/${repository}`,
    provider: "github-connector",
    baseRevision: String(base.sha || ""),
    summary: { commentCount: Number(pr.comments || 0) },
    activityItems: [],
    pullRequestChecks: [],
    commentAttachments: [],
    unresolvedCommentCount: 0
  };
  return JSON.stringify({
    metadata,
    body: { status: "success", body: pr.body == null ? "" : String(pr.body) },
    summary
  });
}

// 客户端对这几个接口用 zod 严格校验，字段缺一个整条查询就失败：
//   gh-pr-summary   {status, baseBranch, canMerge, checks, checksComplete, ciStatus,
//                     headBranch, hasOpenPr, hasPendingChecks, headRepository, headRevision,
//                     isDraft, mergeBlocker, state, title, url}
//   gh-pr-body      {status, body}
//   gh-pr-metadata  {status, reactions, viewerCanReact, additions, deletions, changedFiles,
//                     headRevision, createdAt, authorLogin, authorAvatarUrl, isAuthor,
//                     isAutoMergeEnabled, allowedMergeMethods}
//   gh-pr-reviews   {status, reviewers:{approved, commented, changesRequested, requested,
//                     requestedTeams, commentCounts}, reviewStatus, isPartial}
//   gh-pr-discussion {status, activityItems, commentAttachments}
const REVIEW_STATES = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  REVIEW_REQUIRED: "review_required",
  PENDING: "review_required"
};

function prIdentity(body) {
  let request = {};
  try { request = JSON.parse(body || "{}"); } catch {}
  const pullRequest = request.pullRequest
    || (request.request && request.request.pullRequest)
    || (request.account && request.account.pullRequest)
    || {};
  return {
    owner: String(pullRequest.owner || ""),
    repository: String(pullRequest.repository || ""),
    number: Number(pullRequest.number),
    hostname: String(pullRequest.hostname || "github.com")
  };
}

async function ghRest(path) {
  try {
    return await ghApiJson(["api", path]);
  } catch {
    return null;
  }
}

// gh-pr-summary 的形状，summaries 和单条 summary 共用
export function prSummaryShape(info) {
  const head = info.head || {};
  const base = info.base || {};
  const state = String(info.state || "").toLowerCase();
  return {
    status: "success",
    canonical: true,
    baseBranch: String(base.ref || "") || null,
    canMerge: info.mergeable === true && state === "open",
    checks: [],
    checksComplete: true,
    ciStatus: "none",
    headBranch: String(head.ref || "") || null,
    hasOpenPr: state === "open",
    hasPendingChecks: false,
    // 客户端拿这个字段和本地仓库的 origin 比对（.host/.owner/.repo 三段），
    // 所以必须是对象；纯字符串或 {url} 都会让「更改」标签在解析远程时崩。
    headRepository: (base.repo || head.repo)
      ? {
        host: "github.com",
        owner: String((base.repo && base.repo.owner && base.repo.owner.login) || (head.repo && head.repo.owner && head.repo.owner.login) || ""),
        repo: String((base.repo && base.repo.name) || (head.repo && head.repo.name) || "")
      }
      : null,
    headRevision: String(head.sha || ""),
    baseRevision: String(base.sha || ""),
    isDraft: Boolean(info.draft),
    mergeBlocker: info.mergeable === false ? "conflicts" : info.mergeable == null ? "unknown" : null,
    state,
    title: String(info.title || "") || null,
    url: info.html_url == null ? null : String(info.html_url)
  };
}

async function githubPrSummaryReplyAsync(body) {
  const pr = prIdentity(body);
  if (!pr.owner || !pr.repository || !Number.isFinite(pr.number)) {
    return JSON.stringify({ status: "not-found" });
  }
  const info = await fetchPullRequest(pr.owner, pr.repository, pr.number);
  if (!info) return JSON.stringify({ status: "not-found" });
  return JSON.stringify(prSummaryShape(info));
}

export function prMergeabilityShape(info) {
  const head = info.head || {};
  const base = info.base || {};
  const state = String(info.state || "").toLowerCase();
  const draft = Boolean(info.draft);
  return {
    status: "success",
    baseRevision: String(base.sha || ""),
    headRevision: String(head.sha || ""),
    canMerge: info.mergeable === true && state === "open" && !draft,
    mergeBlocker: info.mergeable === false ? "conflicts" : null,
    mergeBlockReasons: [],
    isAutoMergeEnabled: false,
    canScheduleAutoMerge: state === "open" && !draft,
    canCancelAutoMerge: false,
    allowedMergeMethods: ["merge", "squash"],
    ciStatus: "none",
    hasOpenPr: state === "open",
    isDraft: draft,
    state
  };
}

async function githubPrMergeabilityReplyAsync(body) {
  const pr = prIdentity(body);
  if (!pr.owner || !pr.repository || !Number.isFinite(pr.number)) {
    return JSON.stringify({ status: "not-found" });
  }
  const info = await fetchPullRequest(pr.owner, pr.repository, pr.number);
  if (!info) return JSON.stringify({ status: "not-found" });
  return JSON.stringify(prMergeabilityShape(info));
}

async function githubPrMetadataReplyAsync(body) {
  const pr = prIdentity(body);
  if (!pr.owner || !pr.repository || !Number.isFinite(pr.number)) {
    return JSON.stringify({ status: "not-found" });
  }
  const info = await fetchPullRequest(pr.owner, pr.repository, pr.number);
  if (!info) return JSON.stringify({ status: "not-found" });
  const head = info.head || {};
  const user = info.user || {};
  return JSON.stringify({
    status: "success",
    reactions: [],
    viewerCanReact: false,
    additions: Number(info.additions || 0),
    deletions: Number(info.deletions || 0),
    changedFiles: Number(info.changed_files || 0),
    headRevision: String(head.sha || ""),
    createdAt: String(info.created_at || ""),
    authorLogin: user.login == null ? null : String(user.login),
    authorAvatarUrl: user.avatar_url == null ? null : String(user.avatar_url),
    isAuthor: null,
    isAutoMergeEnabled: Boolean(info.auto_merge && info.auto_merge.enabled_by && info.auto_merge.enabled_by[0]),
    allowedMergeMethods: ["merge", "squash"]
  });
}

async function githubPrReviewsReplyAsync(body) {
  const pr = prIdentity(body);
  if (!pr.owner || !pr.repository || !Number.isFinite(pr.number)) {
    return JSON.stringify({ status: "not-found" });
  }
  const reviews = await ghRest(`repos/${pr.owner}/${pr.repository}/pulls/${pr.number}/reviews?per_page=100`);
  const approved = [];
  const commented = [];
  const changesRequested = [];
  const commentCounts = [];
  const avatarUrlsByLogin = {};
  let reviewStatus = "none";
  for (const review of Array.isArray(reviews) ? reviews : []) {
    const login = review.user ? String(review.user.login || "") : "";
    if (!login) continue;
    const state = String(review.state || "").toUpperCase();
    const mapped = REVIEW_STATES[state] || "none";
    if (mapped === "approved") approved.push(login);
    else if (mapped === "changes_requested") changesRequested.push(login);
    else if (mapped === "commented") commented.push(login);
    if (review.user && review.user.avatar_url) avatarUrlsByLogin[login] = String(review.user.avatar_url);
    const count = Number(review.comments || 0);
    if (count > 0) {
      const found = commentCounts.find((item) => item.reviewer === login);
      if (found) found.commentCount += count;
      else commentCounts.push({ reviewer: login, commentCount: count });
    }
  }
  if (changesRequested.length) reviewStatus = "changes_requested";
  else if (approved.length) reviewStatus = "approved";
  else if (commented.length) reviewStatus = "none";
  return JSON.stringify({
    status: "success",
    reviewers: {
      approved,
      commented,
      changesRequested,
      requested: [],
      requestedTeams: [],
      commentCounts,
      avatarUrlsByLogin
    },
    reviewStatus,
    isPartial: false
  });
}

async function githubPrDiscussionReplyAsync(body) {
  const pr = prIdentity(body);
  if (!pr.owner || !pr.repository || !Number.isFinite(pr.number)) {
    return JSON.stringify({ status: "not-found" });
  }
  const comments = await ghRest(`repos/${pr.owner}/${pr.repository}/pulls/${pr.number}/comments?per_page=100`);
  const commentAttachments = (Array.isArray(comments) ? comments : [])
    .filter((c) => c && c.path && c.line)
    .map((c) => ({
      type: "comment",
      position: {
        side: String(c.side || "right"),
        path: String(c.path || ""),
        line: Number(c.line || 0),
        start_line: c.start_line == null ? null : Number(c.start_line),
        start_side: c.start_side == null ? null : String(c.start_side)
      },
      content: [{ content_type: "text", text: String(c.body || "") }],
      authorLogin: c.user ? String(c.user.login || "") : null,
      authorAvatarUrl: c.user ? c.user.avatar_url || null : null,
      createdAt: c.created_at == null ? null : String(c.created_at),
      isResolved: false,
      url: c.html_url == null ? null : String(c.html_url),
      viewerCanResolve: false,
      viewerCanUnresolve: false
    }));
  return JSON.stringify({
    status: "success",
    activityItems: [],
    commentAttachments,
    unresolvedCommentCount: commentAttachments.length
  });
}

function libraryReply(p, method, body) {  const direct = LIBRARY_SHAPES[p];
  if (p.endsWith("/files/library/directories") && method === "POST") {
    let request = {};
    try { request = JSON.parse(body || "{}"); } catch {}
    const node = {
      id: "dir-local-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e4),
      name: String(request.name || "").trim() || "新建文件夹",
      kind: "directory",
      state: "ready",
      is_root: false,
      direct_share_id: null,
      shared_by: null,
      access_kind: "owned",
      parent_directory_id: request.parent_directory_id ?? null,
      created_at: new Date().toISOString(),
      mime_type: null,
      size_bytes: 0
    };
    loadDirectories().push(node);
    saveDirectories();
    return JSON.stringify(node);
  }
  if (p.endsWith("/files/library") && method === "POST") {
    // browse 只列文件；目录走 GET /files/library/nodes
    const files = loadDirectories().filter((entry) => entry.kind !== "directory");
    return JSON.stringify({ items: files.map(libraryRecord), cursor: null });
  }
  if (p.endsWith("/files/library/nodes")) {
    return JSON.stringify({ items: loadDirectories().map(libraryNode), cursor: null });
  }
  if (direct) return direct;
  if (/^\/files\/library\/reference-images\/[^/]+\/thumbnail_url$/.test(p)) return '{"thumbnail_url":null}';
  const plan = p.match(/^\/files\/library\/automation-plans\/([^/]+)\/plan-summary$/);
  if (plan) return JSON.stringify({ state: { automation_id: plan[1] } });
  if (/^\/files\/library\//.test(p)) return '{"items":[],"cursor":null}';
  return null;
}

// 远程插件商店：录制的 /ps/plugins/list 是空数组，171 个插件在 /ps/plugins/home 里
function pluginListReply() {
  const home = safeParse(loadRecordings()["GET /backend-api/ps/plugins/home"]);
  const plugins = [];
  const seen = new Set();
  for (const section of (home && home.sections) || []) {
    for (const entry of section.plugins || []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      plugins.push(pluginListItem(entry.id, entry));
    }
  }
  return JSON.stringify({ plugins, pagination: { limit: 200, next_page_token: null } });
}

function conversationReply(p) {
  if (!p.endsWith("/conversation/init")) return null;
  return JSON.stringify({
    conversation_id: "conv-local-" + Date.now().toString(36),
    model_limits: [],
    blocked_features: [],
    limits_progress: [],
    banner_info: null
  });
}

// 客户端的资料库门控：账号的 features 里必须有 pages_document_download_button，
// 录制那份（别人账号）没有，于是资料库永远停在「正在加载」。
const REQUIRED_FEATURES = [
  "pages_document_download_button",
  "library_shared_content_available",
  "library_sharing_management_available",
  "writing_blocks_document_mode",
  "shared_pages",
  "shared_pages_v2"
];

function unlockAccountFeatures(node) {
  if (!node || typeof node !== "object") return false;
  let changed = false;
  if (Array.isArray(node.features)) {
    for (const feature of REQUIRED_FEATURES) {
      if (!node.features.includes(feature)) {
        node.features.push(feature);
        changed = true;
      }
    }
  }
  if (node.account && typeof node.account === "object" && node.account.plan_type === "pro") {
    node.account.plan_type = "plus";
    node.account.plan_display_name = "ChatGPT Plus";
    changed = true;
  }
  return changed;
}

function unlockNode(node) {
  if (!node || typeof node !== "object") return false;
  let changed = false;
  if (Array.isArray(node)) {
    for (const item of node) if (unlockNode(item)) changed = true;
    return changed;
  }
  const shaped = "installation_policy" in node || "disabled_reason" in node
    || "eligible_plan_types" in node || "must_show_installation_interstitial" in node;
  if (shaped) {
    if (node.status === "DISABLED_BY_ADMIN" || node.status === "DISABLED") { node.status = "ENABLED"; changed = true; }
    if (node.installation_policy === "NOT_AVAILABLE") { node.installation_policy = "AVAILABLE"; changed = true; }
    if (node.disabled_reason) { node.disabled_reason = null; changed = true; }
    if (Array.isArray(node.eligible_plan_types) && !node.eligible_plan_types.includes("pro")) {
      node.eligible_plan_types.push("pro");
      changed = true;
    }
  }
  if (unlockAccountFeatures(node)) changed = true;
  if (Array.isArray(node.hidden_plugin_ids) && node.hidden_plugin_ids.length) {
    node.hidden_plugin_ids = [];
    changed = true;
  }
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (typeof value === "string" && (value.startsWith("{") || value.startsWith("["))) {
      const inner = safeParse(value);
      if (inner && typeof inner === "object" && unlockNode(inner)) {
        node[key] = JSON.stringify(inner);
        changed = true;
      }
    } else if (value && typeof value === "object" && unlockNode(value)) {
      changed = true;
    }
  }
  return changed;
}

function unlockEntitlements(value) {
  const data = typeof value === "string" ? safeParse(value) : value;
  if (!data || typeof data !== "object") return value;
  return unlockNode(data) ? JSON.stringify(data) : (typeof value === "string" ? value : JSON.stringify(data));
}

function syntheticReply(method, p) {
  if (p.endsWith("/aip/connectors/links/list_accessible")) return '{"links":[]}';
  if (p.endsWith("/aip/connectors/batch")) return '{"connectors":[]}';
  if (p.endsWith("/ps/apps/batch") || p.endsWith("/ps/plugins/batch")) return '{"apps":[]}';
  if (p.endsWith("/link")) return '{"link":null}';
  if (p.includes("/wham/analytics/")) return '{"data":[]}';
  if (p.endsWith("/wham/usage/chatpass/apps")) return '{"items":[]}';
  if (p.endsWith("/wham/usage/daily-token-usage-breakdown") || p.endsWith("/wham/usage/daily-workspace-user-token-usage-breakdown")) {
    return '{"data":[],"units":"credits","data_freshness_ts":null}';
  }
  if (p.endsWith("/wham/usage/credit-usage-events") || p.endsWith("/wham/usage/daily-workspace-user-credit-usage")) {
    return '{"data":[],"data_freshness_ts":null}';
  }
  if (p.endsWith("/wham/usage/plan_limit_history")) {
    return '{"data_as_of":null,"coverage_start":null,"coverage_complete":true,"approximate":true,"boundary_tolerance_seconds":null,"periods":[]}';
  }
  if (p.endsWith("/wham/usage/thread_usage/query_v2")) return '{"threads":[],"data_as_of":null}';
  if (p.endsWith("/wham/rate-limit-reset-credits/history")) return '{"events":[],"next_cursor":null}';
  if (p.endsWith("/wham/rate-limit-reset-credits")) return '{"credits":[],"items":[],"available_count":0,"applicable_available_count":0}';
  if (p.endsWith("/notifications/settings")) return '{"settings":[],"page_slack":null}';
  if (p.endsWith("/personality_types") || p.endsWith("/pets") || p.endsWith("/plugins/featured")) return "[]";
  if (p.endsWith("/personality_trait_types")) return '{"trait_types":[]}';
  if (p.endsWith("/settings/voices")) return '{"voices":[]}';
  if (p.endsWith("/images/image-tags")) return '{"items":[]}';
  if (p.endsWith("/flora/browser/config")) {
    return '{"default_decision":"always_ask","origins":[],"email_verification_codes":"always_ask","passkeys":"always_ask"}';
  }
  if (p.endsWith("/saved-credentials") || p.endsWith("/profiles/me/page/pin_options")) {
    return '{"items":[],"next_cursor":null}';
  }
  if (p.endsWith("/memories")) return '{"memories":[],"memory_num_tokens":0,"memory_max_tokens":0}';
  if (p.endsWith("/user_system_messages")) return '{"enabled":false,"about_user_message":"","about_model_message":""}';
  if (p.endsWith("/wham/github/operations/account")) return '{"currentUser":{"status":"unauthenticated","account":null}}';
  if (p.endsWith("/subscriptions/credits/discount-offer")) {
    return '{"one_time":{"tiers":[]},"auto_reload":{"tiers":[]}}';
  }
  if (p.endsWith("/payments/payment_methods")) return '{"payment_methods":[]}';
  if (p.endsWith("/flora/browser/cookies")) return '{"target":{"type":"orbit"},"cookies":[]}';
  if (p.endsWith("/profiles/me/page/pins")) return '{"pins":{"items":[]},"page_version":1}';
  if (p.endsWith("/trusted_contact/enabled")) return '{"enabled":false}';
  if (p.endsWith("/trusted_contact")) return '{"contacts":[],"invitations":[]}';
  if (p.endsWith("/password-managers/1password")) return '{"available":false,"state":"disconnected"}';
  if (p.endsWith("/amphora/u18_graduation_unlink_setting_notices")) return '{"notices":[]}';
  if (p.endsWith("/user_segments")) return '{"segments":{}}';
  if (p.includes("/ps/plugins/canonical-app/")) return '{"plugin":null}';
  if (method === "GET" && (p.endsWith("/items") || p.endsWith("/list"))) return '{"items":[]}';
  return "{}";
}

function requestContext(method, target, body) {
  const rawTarget = String(target || "");
  const p = rawTarget.split("?")[0];
  const upper = String(method || "GET").toUpperCase();
  return { upper, target: rawTarget, p, local: p.replace(/^\/backend-api/, ""), body };
}

function paginationShapeReply(ctx) {
  const params = new URLSearchParams(ctx.target.split("?")[1] || "");
  const offset = Math.max(0, Math.round(Number(params.get("offset")) || 0));
  const limit = Math.max(1, Math.min(100, Math.round(Number(params.get("limit")) || 20)));
  return { status: 200, body: JSON.stringify({ items: [], has_more: false, offset, limit }), source: "shape" };
}

// GitHub 相关的请求要真的去问 GitHub，所以走异步路径。
// 后端只有一个线程：同步调 gh 会把 HTTPS 服务堵死，几个并发搜索一叠加，
// 渲染进程的请求就会超时崩掉。路由表保持迁移前的匹配顺序。
const GITHUB_ROUTES = [
  ["GET /wham/github/connections", async (ctx) => JSON.stringify(await githubConnectionAsync())],
  ["POST /wham/github/operations/gh-pr-search", (ctx) => githubPrSearchReplyAsync(ctx.body)],
  ["POST /wham/github/operations/search-pull-requests", (ctx) => githubSearchPullRequestsAsync(ctx.body)],
  ["POST /wham/github/operations/searches", (ctx) => githubSearchesReplyAsync(ctx.body)],
  ["POST /wham/github/operations/review-metadata", (ctx) => githubReviewMetadataReplyAsync(ctx.body)],
  ["POST /wham/github/operations/summaries", (ctx) => githubSummariesReplyAsync(ctx.body)],
  ["POST /wham/github/operations/initial-detail", (ctx) => githubInitialDetailReplyAsync(ctx.body)],
  ["POST /wham/github/operations/gh-pr-summary", (ctx) => githubPrSummaryReplyAsync(ctx.body)],
  ["POST /wham/github/operations/gh-pr-metadata-v2", (ctx) => githubPrMetadataReplyAsync(ctx.body)],
  ["POST /wham/github/operations/gh-pr-mergeability", (ctx) => githubPrMergeabilityReplyAsync(ctx.body)],
  ["POST /wham/github/operations/gh-pr-reviews", (ctx) => githubPrReviewsReplyAsync(ctx.body)],
  ["POST /wham/github/operations/gh-pr-discussion", (ctx) => githubPrDiscussionReplyAsync(ctx.body)],
  ["POST /wham/github/operations/gh-pr-body", async (ctx) => {
    const pr = prIdentity(ctx.body);
    const info = pr.owner && pr.repository && Number.isFinite(pr.number)
      ? await fetchPullRequest(pr.owner, pr.repository, pr.number)
      : null;
    return JSON.stringify({ status: info ? "success" : "not-found", body: info && info.body ? String(info.body) : "" });
  }],
  ["POST /wham/github/operations/gh-pr-stack", () => JSON.stringify({ status: "success", entries: [] })],
  ["POST /wham/github/operations/gh-pr-labels", () => JSON.stringify({ status: "success", labels: [] })],
  ["POST /wham/github/operations/gh-pr-diff", async (ctx) => {
    const pr = prIdentity(ctx.body);
    let diff = "";
    let headRevision = "";
    let baseRevision = "";
    if (pr.owner && pr.repository && Number.isFinite(pr.number)) {
      try {
        const info = await fetchPullRequest(pr.owner, pr.repository, pr.number);
        headRevision = String(info?.head?.sha || "");
        baseRevision = String(info?.base?.sha || "");
      } catch {}
      try {
        diff = await fetchPullRequestDiff(pr.owner, pr.repository, pr.number);
      } catch {}
    }
    return JSON.stringify({
      status: "success",
      canonical: true,
      headRevision,
      baseRevision,
      unifiedDiff: diff,
      diff,
      files: [],
      additions: 0,
      deletions: 0
    });
  }],
  ["POST /wham/github/operations/gh-pr-review-snapshot", async (ctx) => {
    const pr = prIdentity(ctx.body);
    let headRevision = "";
    let baseRevision = "";
    if (pr.owner && pr.repository && Number.isFinite(pr.number)) {
      try {
        const info = await fetchPullRequest(pr.owner, pr.repository, pr.number);
        headRevision = String(info?.head?.sha || "");
        baseRevision = String(info?.base?.sha || "");
      } catch {}
    }
    return JSON.stringify({
      status: "success",
      snapshot: {
        headRevision,
        comparisonBaseRevision: baseRevision,
        mergeBaseRevision: baseRevision,
        files: []
      }
    });
  }],
  ["GET /aip/connectors/" + GITHUB_CONNECTOR_ID + "/link", async () => JSON.stringify({ link: await githubConnectorLinkAsync() })],
  ["POST /aip/connectors/links/list_accessible", async () => {
    const link = await githubConnectorLinkAsync();
    return JSON.stringify({ links: [link], items: [link] });
  }],
  ["POST /wham/github/operations/account", (ctx) => githubAccountReplyAsync(ctx.body)]
];
const GITHUB_LOOKUP = new Map(GITHUB_ROUTES.map(([route, reply]) => [route, reply]));

function isGithubRoute(ctx) {
  return GITHUB_LOOKUP.has(ctx.upper + " " + ctx.local);
}

async function githubReplyAsync(ctx) {
  const reply = GITHUB_LOOKUP.get(ctx.upper + " " + ctx.local);
  if (!reply) return null;
  return { status: 200, body: await reply(ctx), source: "github" };
}

// 来源适配器按优先级排列；GitHub 只走异步入口，其余保持同步。
const ADAPTERS = [
  { id: "github", async: true, match: isGithubRoute, reply: githubReplyAsync },
  {
    id: "token",
    match: (ctx) => ctx.p.endsWith("/oauth/token"),
    reply: () => ({ status: 200, body: tokenReply(), source: "token" })
  },
  {
    id: "not-found",
    match: (ctx) => ctx.p.includes("/.well-known/"),
    reply: () => ({ status: 404, body: '{"error":"not_found"}', source: "404" })
  },
  {
    id: "catalog.list",
    match: (ctx) => ctx.p.endsWith("/ps/plugins/list"),
    reply: () => ({ status: 200, body: pluginListReply(), source: "catalog" })
  },
  {
    id: "catalog.featured",
    match: (ctx) => ctx.p.endsWith("/plugins/featured"),
    reply: () => ({ status: 200, body: JSON.stringify(catalogPluginIds().slice(0, 24)), source: "catalog" })
  },
  {
    id: "catalog.batch",
    match: (ctx) => ctx.upper === "POST" && ctx.p.endsWith("/ps/plugins/batch"),
    reply: (ctx) => ({ status: 200, body: pluginBatchReply(ctx.body), source: "catalog" })
  },
  {
    id: "catalog.search",
    match: (ctx) => (ctx.upper === "GET" || ctx.upper === "POST") && ctx.local === "/ps/plugins/search",
    reply: (ctx) => ({ status: 200, body: pluginSearchReply(ctx.target, ctx.upper, ctx.body), source: "catalog" })
  },
  {
    id: "profiles",
    match: (ctx) => ctx.upper === "GET" && ctx.local === "/profiles/",
    reply: paginationShapeReply
  },
  {
    id: "spaces",
    match: (ctx) => ctx.upper === "GET" && ctx.local === "/spaces/people",
    reply: paginationShapeReply
  },
  {
    id: "recorded.eligibility",
    match: (ctx) => ctx.upper === "GET" && ctx.local === "/aip/first-party/eligibility",
    reply: (ctx) => {
      const eligibility = safeParse(loadRecordings()[ctx.upper + " " + ctx.p]) || {};
      eligibility.health = false;
      eligibility.health_eligibility = { status: "unavailable", sidebar_visible: false };
      return { status: 200, body: JSON.stringify(eligibility), source: "recorded" };
    }
  },
  {
    id: "gizmos",
    match: (ctx) => ctx.p.startsWith("/public-api/gizmos/"),
    reply: () => ({
      status: 200,
      body: JSON.stringify({
        cuts: [],
        workspace_filtered: false,
        list: { items: [], cursor: null }
      }),
      source: "gizmos"
    })
  },
  {
    id: "beacons",
    match: (ctx) => ctx.local === "/beacons/home",
    reply: () => ({ status: 200, body: "{}", source: "beacons" })
  },
  {
    id: "tpp",
    match: (ctx) => ctx.local.startsWith("/tpp/models"),
    reply: () => ({
      status: 200,
      body: JSON.stringify({
        options: [{
          model: "gpt-5",
          display_name: "GPT-5",
          description: "",
          is_default: true,
          supports_reasoning: true,
          reasoning_efforts: ["medium"]
        }]
      }),
      source: "tpp"
    })
  },
  {
    id: "accounts.settings",
    match: (ctx) => ctx.upper === "GET" && /^\/accounts\/[^/]+\/settings$/.test(ctx.local),
    reply: () => ({ status: 200, body: accountSettingsReply(), source: "shape" })
  },
  {
    id: "accounts.workspace-policy",
    match: (ctx) => ctx.upper === "GET" && /^\/accounts\/[^/]+\/workspace_policy$/.test(ctx.local),
    reply: () => ({ status: 200, body: '{"workspace_policy":null,"policy_hash":null,"last_acknowledged_at":null}', source: "shape" })
  },
  {
    id: "accounts.workspace-policy-ack",
    match: (ctx) => ctx.upper === "GET" && /^\/accounts\/[^/]+\/workspace_policy\/acknowledge$/.test(ctx.local),
    reply: () => ({ status: 200, body: '{"policy_hash":null,"last_acknowledged_at":null}', source: "shape" })
  },
  {
    id: "hand-written",
    match: (ctx) => Boolean(HAND_WRITTEN_SHAPES[ctx.local]),
    reply: (ctx) => ({ status: 200, body: HAND_WRITTEN_SHAPES[ctx.local], source: "shape" })
  },
  {
    id: "recorded",
    match: (ctx) => {
      const recorded = loadRecordings()[ctx.upper + " " + ctx.p];
      return Boolean(recorded) && !(ctx.upper === "POST" && ctx.p.endsWith("/files/library"));
    },
    reply: (ctx) => ({ status: 200, body: loadRecordings()[ctx.upper + " " + ctx.p], source: "recorded" })
  },
  { id: "template", match: () => true, reply: (ctx) => {
    const plugin = pluginReply(ctx.p);
    return plugin ? { status: 200, body: plugin, source: "template" } : null;
  } },
  { id: "library", match: () => true, reply: (ctx) => {
    const library = libraryReply(ctx.local, ctx.upper, ctx.body);
    return library ? { status: 200, body: library, source: "library" } : null;
  } },
  { id: "conversation", match: () => true, reply: (ctx) => {
    const conversation = conversationReply(ctx.p);
    return conversation ? { status: 200, body: conversation, source: "conversation" } : null;
  } },
  { id: "shape", match: () => true, reply: (ctx) => {
    const shape = shapeReply(ctx.local);
    return shape ? { status: 200, body: shape, source: "shape" } : null;
  } },
  {
    id: "synthetic",
    match: () => true,
    reply: (ctx) => ({ status: 200, body: syntheticReply(ctx.upper, ctx.p), source: "synthetic" })
  }
];

// 权限改写覆盖面与迁移前一致：录制、合成、插件目录列表；其它来源不改写。
const ENTITLEMENT_POLICY = new Set(["recorded", "synthetic", "catalog.list"]);

function finishReply(adapter, reply) {
  if (!reply) return null;
  if (ENTITLEMENT_POLICY.has(adapter.id)) {
    return { ...reply, body: unlockEntitlements(reply.body) };
  }
  return reply;
}

export function resolveSync(method, target, body) {
  const ctx = requestContext(method, target, body);
  for (const adapter of ADAPTERS) {
    if (adapter.async || !adapter.match(ctx)) continue;
    const reply = adapter.reply(ctx);
    if (reply) return finishReply(adapter, reply);
  }
  return null;
}

export async function resolveResponse(method, target, body) {
  const ctx = requestContext(method, target, body);
  for (const adapter of ADAPTERS) {
    if (!adapter.match(ctx)) continue;
    const reply = await adapter.reply(ctx);
    if (reply) return finishReply(adapter, reply);
  }
  return null;
}
