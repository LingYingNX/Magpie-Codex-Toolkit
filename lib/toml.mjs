function escapeRegExp(value) {
  return String(value)
    .replaceAll("\\", "\\\\")
    .replaceAll(".", "\\.")
    .replaceAll("*", "\\*")
    .replaceAll("+", "\\+")
    .replaceAll("?", "\\?")
    .replaceAll("^", "\\^")
    .replaceAll("$", "\\$")
    .replaceAll("{", "\\{")
    .replaceAll("}", "\\}")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replaceAll("|", "\\|")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

export function splitLines(text) {
  const eol = String(text).includes("\r\n") ? "\r\n" : "\n";
  const lines = String(text).split(/\r?\n/);
  const trailing = lines.length > 1 && lines.at(-1) === "";
  if (trailing) lines.pop();
  return { lines, eol, trailing };
}

export function joinLines(lines, eol, trailing = true) {
  let text = lines.join(eol);
  if (trailing && text && !text.endsWith(eol)) text += eol;
  return text;
}

export function sectionName(line) {
  const match = String(line).match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
  return match ? match[1].trim() : null;
}

const VALUE_SOURCE = "(\"(?:[^\"\\\\]|\\\\.)*\"|'[^']*'|[^#]*?)";

function valuePattern(key) {
  return new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=\\s*" + VALUE_SOURCE + "\\s*(?:#.*)?$");
}

export function topLevelValue(text, key) {
  const { lines } = splitLines(text);
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = valuePattern(key);
  for (let index = 0; index < limit; index += 1) {
    const match = lines[index].match(pattern);
    if (!match || !match[1].trim()) continue;
    return unquote(match[1].trim());
  }
  return null;
}

function unquote(value) {
  const text = String(value).trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1);
  return text;
}

export function formatToml(value) {
  if (value && typeof value === "object" && value.raw !== undefined) return String(value.raw);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(String(value));
}

export function ensureTopLevel(lines, key, value) {
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = 0; index < limit; index += 1) {
    if (pattern.test(lines[index])) return;
  }
  lines.splice(limit, 0, key + " = " + formatToml(value));
}

export function setTopLevel(lines, key, value) {
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = 0; index < limit; index += 1) {
    if (pattern.test(lines[index])) {
      lines[index] = key + " = " + formatToml(value);
      return;
    }
  }
  lines.splice(limit, 0, key + " = " + formatToml(value));
}

// 和 ensureTopLevel 一样「没有才写」，但写的是已经格式化好的 raw 串。
// 这样 patchCodexConfig 能直接消费 MANAGED_TOP_LEVEL（写入与还原共用一张表）。
function ensureTopLevelRaw(lines, key, raw) {
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = 0; index < limit; index += 1) {
    if (pattern.test(lines[index])) return;
  }
  lines.splice(limit, 0, key + " = " + raw);
}

export function setSectionKey(lines, section, key, value) {
  const bounds = sectionBounds(lines, section);
  if (!bounds) {
    if (lines.length && lines.at(-1) !== "") lines.push("");
    lines.push("[" + section + "]");
    lines.push(key + " = " + formatToml(value));
    return;
  }
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = bounds.start + 1; index < bounds.end; index += 1) {
    if (pattern.test(lines[index])) {
      lines[index] = key + " = " + formatToml(value);
      return;
    }
  }
  lines.splice(bounds.end, 0, key + " = " + formatToml(value));
}

export function removeSection(lines, section) {
  const bounds = sectionBounds(lines, section);
  if (!bounds) return;
  let start = bounds.start;
  while (start > 0 && lines[start - 1] === "") start -= 1;
  lines.splice(start, bounds.end - start);
}

export function removeTopLevelKey(lines, key) {
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = limit - 1; index >= 0; index -= 1) {
    if (pattern.test(lines[index])) lines.splice(index, 1);
  }
}

function sectionBounds(lines, section) {
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (sectionName(lines[index]) === section) { start = index; break; }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (sectionName(lines[index]) !== null) { end = index; break; }
  }
  return { start, end };
}

function topLevelRaw(text, key) {
  const { lines } = splitLines(text);
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = valuePattern(key);
  for (let index = 0; index < limit; index += 1) {
    const match = lines[index].match(pattern);
    if (match && match[1].trim()) return match[1].trim();
  }
  return null;
}

function sectionRaw(text, section, key) {
  const { lines } = splitLines(text);
  const bounds = sectionBounds(lines, section);
  if (!bounds) return null;
  const pattern = valuePattern(key);
  for (let index = bounds.start + 1; index < bounds.end; index += 1) {
    const match = lines[index].match(pattern);
    if (match && match[1].trim()) return match[1].trim();
  }
  return null;
}

function setTopLevelRaw(lines, key, raw) {
  const firstSection = lines.findIndex((line) => sectionName(line) !== null);
  const limit = firstSection === -1 ? lines.length : firstSection;
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = 0; index < limit; index += 1) {
    if (pattern.test(lines[index])) { lines[index] = key + " = " + raw; return; }
  }
  lines.splice(limit, 0, key + " = " + raw);
}

function setSectionRaw(lines, section, key, raw) {
  const bounds = sectionBounds(lines, section);
  if (!bounds) {
    if (lines.length && lines.at(-1) !== "") lines.push("");
    lines.push("[" + section + "]");
    lines.push(key + " = " + raw);
    return;
  }
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = bounds.start + 1; index < bounds.end; index += 1) {
    if (pattern.test(lines[index])) { lines[index] = key + " = " + raw; return; }
  }
  lines.splice(bounds.end, 0, key + " = " + raw);
}

function removeSectionKey(lines, section, key) {
  const bounds = sectionBounds(lines, section);
  if (!bounds) return;
  const pattern = new RegExp("^\\s*" + escapeRegExp(key) + "\\s*=");
  for (let index = bounds.end - 1; index > bounds.start; index -= 1) {
    if (pattern.test(lines[index])) lines.splice(index, 1);
  }
}

function sectionBodyFromLines(lines, section) {
  const bounds = sectionBounds(lines, section);
  if (!bounds) return null;
  return lines.slice(bounds.start + 1, bounds.end);
}

function insertSection(lines, section, body) {
  if (lines.length && lines.at(-1) !== "") lines.push("");
  lines.push("[" + section + "]");
  for (const line of body) lines.push(line);
}

function insertSectionBefore(lines, index, section, body) {
  const block = ["[" + section + "]"].concat(body);
  if (index > 0 && lines[index - 1] !== "") block.unshift("");
  lines.splice(index, 0, ...block);
}

function nextSectionName(lines, section) {
  const bounds = sectionBounds(lines, section);
  if (!bounds) return null;
  for (let index = bounds.end; index < lines.length; index += 1) {
    const name = sectionName(lines[index]);
    if (name) return name;
  }
  return null;
}

export function patchCodexConfig(text, gateway, model) {
  const { lines, eol, trailing } = splitLines(text);
  removeSection(lines, "features.in_app_local_automation");

  // 写入与「还原时判断这个值是不是我们写的」共用 MANAGED_TOP_LEVEL / MANAGED_SECTION_KEYS
  // 这一张表：以前两处各写一遍，改一处漏一处就会让注入的键永久留在用户配置里。
  for (const item of MANAGED_TOP_LEVEL) {
    const raw = item.raw(gateway, model);
    if (item.ensure) ensureTopLevelRaw(lines, item.key, raw);
    else setTopLevelRaw(lines, item.key, raw);
  }
  for (const item of MANAGED_SECTION_KEYS) {
    setSectionRaw(lines, item.section, item.key, item.raw(gateway, model));
  }

  return joinLines(lines, eol, trailing);
}


const MANAGED_TOP_LEVEL = [
  { key: "model_provider", raw: () => formatToml("magpie") },
  { key: "model", raw: (gateway, model) => formatToml(model) },
  { key: "openai_base_url", raw: (gateway) => formatToml(gateway + "/backend-api/codex") },
  { key: "model_catalog_json", raw: () => formatToml("magpie-models.json") },
  { key: "chatgpt_base_url", raw: () => formatToml("https://localhost:8000/backend-api/") },
  { key: "approval_policy", raw: () => formatToml("on-request"), ensure: true },
  { key: "sandbox_mode", raw: () => formatToml("read-only"), ensure: true },
  { key: "web_search", raw: () => formatToml("cached"), ensure: true },
  { key: "model_verbosity", raw: () => formatToml("medium"), ensure: true },
  { key: "model_reasoning_summary", raw: () => formatToml("auto"), ensure: true },
  { key: "model_reasoning_effort", raw: () => formatToml("medium"), ensure: true }
];

const MANAGED_SECTION_KEYS = [
  { section: "features", key: "in_app_local_automation", raw: () => formatToml(false) },
  { section: "windows", key: "sandbox", raw: () => formatToml("unelevated") },
  { section: "analytics", key: "enabled", raw: () => formatToml(false) },
  { section: 'plugins."codex-app-tools@openai-bundled"', key: "enabled", raw: () => formatToml(false) },
  { section: "features.async_compaction", key: "enabled", raw: () => formatToml(true) },
  { section: "features.async_compaction", key: "model_async_compact_threshold_percent", raw: () => formatToml(65) },
  { section: "model_providers.magpie", key: "name", raw: () => formatToml("magpie") },
  { section: "model_providers.magpie", key: "base_url", raw: (gateway) => formatToml(gateway + "/v1") },
  { section: "model_providers.magpie", key: "wire_api", raw: () => formatToml("responses") },
  { section: "model_providers.magpie", key: "experimental_bearer_token", raw: () => formatToml("magpie") },
  { section: "model_providers.magpie", key: "requires_openai_auth", raw: () => formatToml(true) },
  { section: "model_providers.magpie", key: "http_headers", raw: () => '{ "x-openai-actor-authorization" = "magpie" }' },
  { section: "model_providers.magpie", key: "capabilities", raw: () => '{ "remote_compaction" = "v2" }' },
  { section: "mcp_servers.magpie", key: "url", raw: (gateway) => formatToml(gateway + "/mcp/magpie/hub/codex") }
];

const CREATED_SECTIONS = [
  "model_providers.magpie",
  "mcp_servers.magpie",
  "features.async_compaction",
  "analytics",
  "windows",
  'plugins."codex-app-tools@openai-bundled"'
];

const REMOVED_SECTIONS = ["features.in_app_local_automation"];

// Codex 自己也会改写 config.toml（改设置时重写整个文件），内联表可能被重排：
// 空格、顺序、引号风格都会变。还原时如果按原文逐字符比对，就会认不出
// 「这行还是我们注入的那行」，注入的键于是永久留在用户配置里。
// 这里把值归一化后再比：内联表拆成「键=值」排序，普通值折叠空白。
export function normalizeValue(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (text.startsWith("{") && text.endsWith("}")) {
    const body = text.slice(1, -1);
    const pairs = [];
    const re = /("(?:[^"\\]|\\.)*"|[A-Za-z0-9_.\-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^,]+)/g;
    let match;
    while ((match = re.exec(body))) {
      const key = match[1].replace(/^"|"$/g, "").trim();
      const value = match[2].replace(/\s+/g, "").replace(/"+/g, "");
      pairs.push(key + "=" + value);
    }
    if (pairs.length) return "{" + pairs.sort().join(",") + "}";
  }
  return text.replace(/\s+/g, " ").replace(/,\s*$/, "");
}

function sameTomlValue(currentRaw, injectedRaw) {
  return normalizeValue(currentRaw) === normalizeValue(injectedRaw);
}

export function restoreManagedConfig(currentText, originalText = "", gateway = "", model = "") {
  const current = splitLines(currentText);
  const original = splitLines(originalText);

  for (const item of MANAGED_TOP_LEVEL) {
    const currentRaw = topLevelRaw(currentText, item.key);
    const injectedRaw = item.raw(gateway, model);
    if (currentRaw !== null && sameTomlValue(currentRaw, injectedRaw)) {
      const originalRaw = topLevelRaw(originalText, item.key);
      if (originalRaw === null) removeTopLevelKey(current.lines, item.key);
      else setTopLevelRaw(current.lines, item.key, originalRaw);
    }
  }

  for (const item of MANAGED_SECTION_KEYS) {
    const currentRaw = sectionRaw(currentText, item.section, item.key);
    const injectedRaw = item.raw(gateway, model);
    if (currentRaw !== null && sameTomlValue(currentRaw, injectedRaw)) {
      const originalRaw = sectionRaw(originalText, item.section, item.key);
      if (originalRaw === null) removeSectionKey(current.lines, item.section, item.key);
      else setSectionRaw(current.lines, item.section, item.key, originalRaw);
    }
  }

  for (const section of CREATED_SECTIONS) {
    const originalHad = sectionBounds(original.lines, section) !== null;
    const bounds = sectionBounds(current.lines, section);
    if (!originalHad && bounds) {
      const body = current.lines.slice(bounds.start + 1, bounds.end).filter((line) => line.trim() !== "");
      if (body.length === 0) removeSection(current.lines, section);
    }
  }

  for (const section of REMOVED_SECTIONS) {
    const originalBody = sectionBodyFromLines(original.lines, section);
    const currentBody = sectionBodyFromLines(current.lines, section);
    if (originalBody && currentBody === null) {
      const anchor = nextSectionName(original.lines, section);
      const bounds = anchor ? sectionBounds(current.lines, anchor) : null;
      if (bounds) insertSectionBefore(current.lines, bounds.start, section, originalBody);
      else insertSection(current.lines, section, originalBody);
    }
  }

  return joinLines(current.lines, current.eol, current.trailing);
}
