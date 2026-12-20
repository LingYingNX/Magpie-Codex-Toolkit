import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replyFor, replyForAsync } from "../lib/chatgpt-compat.mjs";
import { resolveResponse, resolveSync } from "../lib/compat-resolver.mjs";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "codex-toolbox-adapters-"));
process.env.MAGPIE_CONFIG_DIR = sandbox;
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function json(reply) {
  return JSON.parse(reply.body);
}

// 契约：每条来源都必须回 {status, body, source}，body 是可解析 JSON，source 标明来源。
function assertReplyContract(reply, source) {
  assert.equal(typeof reply.status, "number");
  assert.equal(typeof reply.body, "string");
  assert.equal(reply.source, source);
  JSON.parse(reply.body);
}

test("recordings adapter replays the recorded body and reports source recorded", async () => {
  const sync = replyFor("GET", "/backend-api/me");
  assertReplyContract(sync, "recorded");
  assert.equal(json(sync).object, "user");
  const asyncReply = await replyForAsync("GET", "/backend-api/me");
  assert.deepEqual(asyncReply, sync);
});

test("template adapter synthesizes a catalog plugin detail for any id", () => {
  const reply = replyFor("GET", "/backend-api/ps/plugins/plugin_connector_1p_95d39881713c8191931482a62d6edff9");
  assertReplyContract(reply, "template");
  const plugin = json(reply);
  assert.equal(plugin.id, "plugin_connector_1p_95d39881713c8191931482a62d6edff9");
  assert.equal(typeof plugin.release.interface.display_name, "string");
});

test("library adapter answers browse records and node lists with different shapes", async () => {
  const browse = replyFor("POST", "/backend-api/files/library", JSON.stringify({ limit: 50 }));
  assertReplyContract(browse, "library");
  for (const record of json(browse).items) {
    assert.equal(typeof record.file_name, "string");
    assert.equal("node" in record, false);
  }
  const nodes = await replyForAsync("GET", "/backend-api/files/library/nodes");
  assertReplyContract(nodes, "library");
  assert.ok(Array.isArray(json(nodes).items));
});

test("conversation adapter answers conversation/init with an id", async () => {
  const reply = await resolveResponse("POST", "/backend-api/conversation/init", "{}");
  assertReplyContract(reply, "conversation");
  const body = json(reply);
  assert.match(body.conversation_id, /^conv-local-/);
  assert.deepEqual(body.blocked_features, []);
});

test("shape catalog adapter fills paths the recordings do not cover", async () => {
  const reply = await resolveResponse("GET", "/backend-api/wham/settings/code_review", "");
  assertReplyContract(reply, "shape");
  assert.deepEqual(json(reply).repo_review_settings, []);
});

test("synthetic adapter is the last resort and keeps the empty JSON contract", async () => {
  const reply = await resolveResponse("GET", "/backend-api/something/new", "");
  assertReplyContract(reply, "synthetic");
  assert.equal(reply.body, "{}");
});

test("GitHub routes resolve asynchronously and fall back to the sync resolver for everything else", async () => {
  const stack = await replyForAsync("POST", "/backend-api/wham/github/operations/gh-pr-stack", "{}");
  assertReplyContract(stack, "github");
  assert.deepEqual(json(stack), { status: "success", entries: [] });
  const labels = await replyForAsync("POST", "/backend-api/wham/github/operations/gh-pr-labels", "{}");
  assert.deepEqual(json(labels), { status: "success", labels: [] });
  assert.equal(resolveSync("POST", "/backend-api/wham/github/operations/gh-pr-stack", "{}").source, "synthetic");
  assert.deepEqual(await replyForAsync("GET", "/backend-api/beacons/home"), replyFor("GET", "/backend-api/beacons/home"));
});

test("entitlement policy rewrites recorded, synthetic and catalog payloads but leaves templates alone", async () => {
  const recorded = JSON.parse(fs.readFileSync("compat/recordings.json", "utf8"))["POST /backend-api/wham/statsig/bootstrap"];
  const rawHidden = [];
  JSON.parse(JSON.parse(recorded).statsigPayload, (key, value) => {
    if (key === "hidden_plugin_ids") rawHidden.push(value);
    return value;
  });
  assert.ok(rawHidden.some((ids) => ids.length > 0), "the recording hides bundled plugins");
  const bootstrap = json(await replyForAsync("POST", "/backend-api/wham/statsig/bootstrap", "{}"));
  const seen = [];
  JSON.parse(bootstrap.statsigPayload, (key, value) => {
    if (key === "hidden_plugin_ids") seen.push(value);
    return value;
  });
  assert.equal(seen.length, rawHidden.length);
  assert.ok(seen.every((ids) => Array.isArray(ids) && ids.length === 0), "every hidden_plugin_ids list is emptied");
  const synthetic = json(await resolveResponse("GET", "/backend-api/wham/usage/chatpass/apps", ""));
  assert.deepEqual(synthetic, { items: [] });
  const catalog = json(await resolveResponse("GET", "/backend-api/ps/plugins/list", ""));
  assert.ok(catalog.plugins.every((plugin) => plugin.status === "ENABLED"));
  assert.ok(catalog.plugins.every((plugin) => plugin.installation_policy === "AVAILABLE"));
});
