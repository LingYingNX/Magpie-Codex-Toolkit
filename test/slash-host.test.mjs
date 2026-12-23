import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSlashHost, setSlashEnabled, slashStatus, statusTime } from "../lib/slash-host.mjs";

function tempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "slash-test-"));
  return { MAGPIE_CONFIG_DIR: path.join(root, "magpie") };
}

function fakeChild(pid) {
  return { pid, exitCode: null, signalCode: null, killed: false, on() {}, kill() {} };
}

test("fresh install reads as off", () => {
  const env = tempEnv();
  assert.equal(slashStatus(env).enabled, false);
});

test("enable writes the flags the host watches and spawns the host", async () => {
  const env = tempEnv();
  const spawned = [];
  const host = createSlashHost({ env, spawnImpl: () => { const c = fakeChild(9000 + spawned.length); spawned.push(1); return c; }, killTreeImpl() {}, killMatchImpl() {} });
  const status = await host.set(true);
  assert.equal(status.enabled, true);
  assert.equal(status.running, true);
  const dir = slashStatus(env).dir;
  assert.equal(fs.existsSync(path.join(dir, "enabled")), true);
  assert.equal(fs.existsSync(path.join(dir, "refresh")), true);
  assert.equal(fs.existsSync(path.join(dir, "disabled")), false);
  assert.equal(spawned.length, 1);
});

test("disable clears enabled and leaves the disabled flag for the host", async () => {
  const env = tempEnv();
  const host = createSlashHost({ env, spawnImpl: () => fakeChild(1), killTreeImpl() {}, killMatchImpl() {}, delay: async () => {}, uninstallTimeoutMs: 50 });
  await host.set(true);
  const status = await host.set(false);
  assert.equal(status.enabled, false);
  assert.equal(status.running, false);
  assert.match(status.lastError, /卸载确认超时/);
  const dir = slashStatus(env).dir;
  assert.equal(fs.existsSync(path.join(dir, "disabled")), true);
  assert.equal(fs.existsSync(path.join(dir, "enabled")), false);
});

test("disable waits for the host to report it uninstalled before killing it", async () => {
  const env = tempEnv();
  const dir = slashStatus(env).dir;
  const killed = [];
  const host = createSlashHost({
    env,
    spawnImpl: () => fakeChild(77),
    killTreeImpl: (pid) => killed.push(pid),
    killMatchImpl() {},
    delay: async () => {
      fs.mkdirSync(dir, { recursive: true });
      const disableToken = fs.readFileSync(path.join(dir, "disabled"), "utf8");
      fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ state: "disabled", pid: 77, disableToken, at: new Date().toISOString() }));
    }
  });
  await host.set(true);
  const result = await host.set(false);
  assert.equal(result.lastError, null);
  assert.deepEqual(killed, [77]);
  assert.equal(host.status().running, false);
});

test("reconcile respawns only when the switch is on", () => {
  const env = tempEnv();
  const spawned = [];
  const host = createSlashHost({ env, spawnImpl: () => { spawned.push(1); return fakeChild(spawned.length); }, killTreeImpl() {}, killMatchImpl() {} });
  assert.equal(host.reconcile().running, false);
  assert.equal(spawned.length, 0);
  setSlashEnabled(true, env);
  assert.equal(host.reconcile().running, true);
  assert.equal(spawned.length, 1);
});

test("a host that fails to spawn reverts the switch and reports the error", async () => {
  const env = tempEnv();
  const host = createSlashHost({
    env,
    spawnImpl: () => { throw new Error("spawn boom"); },
    killTreeImpl() {},
    killMatchImpl() {}
  });
  const status = await host.set(true);
  assert.equal(status.enabled, false, "起不来就不能停在「开」");
  assert.match(String(status.lastError), /spawn boom/);
  assert.equal(fs.existsSync(path.join(slashStatus(env).dir, "enabled")), false);
});

test("statusTime tolerates PowerShell's 7-digit fractional seconds", () => {
  assert.equal(statusTime("2026-12-20T11:08:31.3696155+08:00"), Date.parse("2026-12-20T11:08:31.369+08:00"));
  assert.equal(statusTime(""), 0);
  assert.equal(statusTime(null), 0);
  assert.equal(statusTime("nope"), 0);
});
