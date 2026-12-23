import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostCommandPattern } from "../lib/host-supervisor.mjs";
import { createHosts } from "../lib/hosts.mjs";
import { createSlashHost, setSlashEnabled, slashStatus } from "../lib/slash-host.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "host supervisor "));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const env = { MAGPIE_CONFIG_DIR: root, SKIN_DIR: path.join(root, "skin") };
  fs.mkdirSync(env.SKIN_DIR);
  fs.writeFileSync(path.join(env.SKIN_DIR, "skin-host.ps1"), "");
  return env;
}

function child(pid) {
  return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, killed: false });
}

function writeStatus(env, value) {
  fs.writeFileSync(path.join(slashStatus(env).dir, "status.json"), JSON.stringify({
    at: new Date().toISOString(), ...value
  }));
}

function disableToken(env) {
  return fs.readFileSync(path.join(slashStatus(env).dir, "disabled"), "utf8");
}

test("orphan matching requires the complete launch command and owned script path", () => {
  const script = "E:/tool box/hosts/slash/slash-host.ps1";
  const args = ["-NoProfile", "-File", script];
  const pattern = new RegExp(hostCommandPattern("powershell.exe", args), "i");
  assert.ok(pattern.test('"C:\\Windows\\System32\\powershell.exe" -NoProfile -File "E:\\tool box\\hosts\\slash\\slash-host.ps1"'));
  assert.ok(!pattern.test('powershell.exe -NoProfile -File "E:/other/hosts/slash/slash-host.ps1"'));
  assert.ok(!pattern.test(`node.exe -NoProfile -File "${script}"`));
  assert.ok(!pattern.test(`powershell.exe -Command "-NoProfile -File ${script}"`));
  assert.ok(!pattern.test(`powershell.exe -NoProfile -File "${script}.bak"`));
});

test("ordinary crash retains desired state, backs off, ignores old events and stops retrying after disable", (t) => {
  const env = fixture(t);
  let now = 100;
  const children = [];
  const host = createHosts({
    env, now: () => now, spawnImpl() { const c = child(children.length + 1); children.push(c); return c; },
    killTreeImpl() {}, killMatchImpl() {}
  });
  host.set("skin", true);
  assert.equal(host.status().skin.ready, false);
  children[0].emit("exit", 1, null);
  const crashed = host.status().skin;
  assert.equal(crashed.enabled, true);
  assert.equal(crashed.running, false);
  assert.match(crashed.lastError, /宿主退出/);
  host.ensureHost("skin");
  assert.equal(children.length, 1);
  now = crashed.retryAt;
  host.ensureHost("skin");
  assert.equal(children.length, 2);
  children[0].emit("error", new Error("late event"));
  assert.equal(host.status().skin.lastError, null);
  children[1].emit("exit", 1, null);
  assert.equal(host.status().skin.retryAt - now, 2000);
  host.set("skin", false);
  now += 100000;
  host.ensureHost("skin");
  assert.equal(children.length, 2);
});

test("ordinary failed stop preserves pid and retries stop instead of spawning", (t) => {
  const env = fixture(t);
  let now = 100;
  let spawns = 0;
  const killed = [];
  const host = createHosts({
    env, now: () => now, spawnImpl() { spawns++; return child(42); }, killMatchImpl() {},
    killTreeImpl(pid) { killed.push(pid); if (killed.length === 1) throw new Error("access denied"); }
  });
  host.set("skin", true);
  assert.throws(() => host.set("skin", false), /access denied/);
  const failed = host.status().skin;
  assert.equal(failed.enabled, false);
  assert.equal(failed.running, true);
  assert.equal(failed.pid, 42);
  assert.equal(failed.pendingDisable, true);
  host.ensureHost("skin");
  assert.deepEqual(killed, [42]);
  now = failed.retryAt;
  host.ensureHost("skin");
  assert.deepEqual(killed, [42, 42]);
  assert.equal(spawns, 1);
  assert.equal(host.status().skin.pendingDisable, false);
});

test("ordinary readiness and injection error are scoped to the current pid and launch instance", (t) => {
  const env = fixture(t);
  let launch;
  const host = createHosts({
    env, spawnImpl(_exe, _args, options) {
      launch = options.env;
      return child(10);
    }, killTreeImpl() {}, killMatchImpl() {}
  });
  host.set("skin", true);
  const writeAck = (phase, extra = {}) => fs.writeFileSync(launch.CODEX_TOOLBOX_HOST_STATUS_FILE,
    JSON.stringify({ pid: 10, instance: launch.CODEX_TOOLBOX_HOST_INSTANCE, phase, ...extra }));
  writeAck("ready", { instance: "old instance" });
  assert.equal(host.status().skin.ready, false);
  writeAck("ready", { pid: 9 });
  assert.equal(host.status().skin.ready, false);
  writeAck("ready");
  assert.equal(host.status().skin.ready, true);
  assert.equal(host.status().skin.phase, "ready");
  writeAck("waiting");
  assert.equal(host.status().skin.ready, false);
  assert.equal(host.status().skin.phase, "waiting");
  writeAck("error", { error: "injection failed" });
  assert.equal(host.status().skin.lastError, "injection failed");
  const previousInstance = launch.CODEX_TOOLBOX_HOST_INSTANCE;
  host.set("skin", false);
  host.set("skin", true);
  assert.notEqual(launch.CODEX_TOOLBOX_HOST_INSTANCE, previousInstance);
  assert.equal(host.status().skin.lastError, null);
  assert.equal(host.status().skin.ready, false);
});

test("slash accepts only the current disable token and worker pid; retry retains marker", async (t) => {
  const env = fixture(t);
  let spawns = 0;
  let confirm = false;
  const host = createSlashHost({
    env, spawnImpl: () => child(++spawns), killTreeImpl() {}, killMatchImpl() {},
    uninstallTimeoutMs: 40,
    delay: async () => {
      const token = disableToken(env);
      writeStatus(env, { state: "disabled", pid: confirm ? spawns : 100, disableToken: token });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  });
  await host.set(true);
  writeStatus(env, { pid: 1, state: "disabled", disableToken: "old-request" });
  const failed = await host.set(false);
  assert.equal(failed.pendingDisable, true);
  assert.match(failed.lastError, /确认超时/);
  const token = disableToken(env);
  confirm = true;
  const recovered = await host.set(false);
  assert.equal(disableToken(env), token);
  assert.equal(recovered.pendingDisable, false);
  assert.equal(recovered.lastError, null);
  assert.equal(recovered.running, false);
  host.ensure();
  assert.equal(spawns, 2);
});

test("slash reconcile resumes unconfirmed close, coalesces retries and stops launching after confirmation", async (t) => {
  const env = fixture(t);
  setSlashEnabled(false, env);
  const token = disableToken(env);
  writeStatus(env, { state: "error", pid: 23, disableToken: token, error: "renderer error" });
  let spawns = 0;
  let release;
  const host = createSlashHost({
    env, spawnImpl: () => child(++spawns), killTreeImpl() {}, killMatchImpl() {},
    delay: () => new Promise((resolve) => { release = resolve; })
  });
  assert.equal(host.status().pendingDisable, true);
  assert.equal(host.status().lastError, "renderer error");
  assert.equal(host.reconcile().phase, "stopping");
  assert.equal(host.ensure().enabled, false);
  assert.equal(spawns, 1);
  await assert.rejects(host.set(true), /正在卸载/);
  const closing = host.set(false);
  writeStatus(env, { state: "disabled", pid: 1, disableToken: token });
  release();
  assert.equal((await closing).pendingDisable, false);
  assert.equal(host.reconcile().running, false);
  assert.equal(spawns, 1);
  assert.equal(createSlashHost({ env }).status().pendingDisable, false);
});

test("slash readiness uses current pid and recent running acknowledgement", async (t) => {
  const env = fixture(t);
  const host = createSlashHost({ env, spawnImpl: () => child(5), killTreeImpl() {}, killMatchImpl() {} });
  await host.set(true);
  writeStatus(env, { state: "running", pid: 6 });
  assert.equal(host.status().ready, false);
  writeStatus(env, { state: "running", pid: 5, at: new Date(Date.now() - 30000).toISOString() });
  assert.equal(host.status().ready, false);
  writeStatus(env, { state: "running", pid: 5 });
  assert.equal(host.status().ready, true);
});

test("slash automatic cleanup retries use increasing backoff without enabling the feature", async (t) => {
  const env = fixture(t);
  setSlashEnabled(false, env);
  let now = 100;
  let spawns = 0;
  const host = createSlashHost({
    env, now: () => now,
    spawnImpl() { spawns++; throw new Error("cleanup launch failed"); },
    killTreeImpl() {}, killMatchImpl() {}
  });
  host.reconcile();
  await new Promise((resolve) => setImmediate(resolve));
  const first = host.status();
  assert.equal(first.pendingDisable, true);
  assert.equal(first.enabled, false);
  assert.equal(spawns, 1);
  host.ensure();
  assert.equal(spawns, 1);
  now = first.retryAt;
  host.ensure();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns, 2);
  assert.ok(host.status().retryAt - now > first.retryAt - 100);
  assert.equal(host.status().enabled, false);
});
