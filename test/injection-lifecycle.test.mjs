import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInjectionLifecycle } from "../lib/injection-lifecycle.mjs";
import { paths, state, setInjection } from "../lib/config.mjs";
import { enableVirtualAuth, disableVirtualAuth, virtualAuthStatus } from "../lib/virtual-auth.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toolbox-injection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CODEX_HOME: path.join(root, "codex"), MAGPIE_CONFIG_DIR: path.join(root, "magpie") };
  const location = paths(env);
  fs.mkdirSync(location.codexDir, { recursive: true });
  const config = 'model_provider = "other"\nmodel = "old"\n';
  const auth = Buffer.from('{"OPENAI_API_KEY":"fixture","auth_mode":"apikey"}\r\n');
  fs.writeFileSync(location.configFile, config);
  fs.writeFileSync(location.authFile, auth);
  const journalFile = path.join(location.magpieDir, "operation.json");
  const events = [];
  const active = new Set();
  const faults = new Set();
  const real = {
    config: { enable: () => setInjection(true, env), disable: () => setInjection(false, env) },
    "virtual login": { enable: () => enableVirtualAuth(location), disable: () => disableVirtualAuth(location) }
  };
  const labels = ["certificate", "virtual login", "launch env", "daemon", "config", "takeover"];
  const operations = Object.fromEntries(labels.map((label) => [label, {
    healthy: () => label === "config" ? state(env).enabled && state(env).injected
      : label === "virtual login" ? virtualAuthStatus(location).active : active.has(label),
    enable() {
      events.push("+" + label);
      active.add(label);
      real[label]?.enable();
      if (faults.has("+" + label)) throw new Error("fixture failed " + label);
    },
    disable() {
      events.push("-" + label);
      if (faults.has("-" + label)) throw new Error("fixture failed " + label);
      real[label]?.disable();
      active.delete(label);
    }
  }]));
  const create = () => createInjectionLifecycle({ journalFile, operations, readState: () => state(env) });
  return { location, env, auth, config, journalFile, events, active, faults, create };
}

for (const failed of ["certificate", "virtual login", "launch env", "daemon", "config"]) {
  test("enable failure compensates attempted steps: " + failed, async (t) => {
    const f = fixture(t);
    f.faults.add("+" + failed);
    const result = await f.create().execute("enable");
    assert.match(result.lastError, /fixture failed/);
    assert.equal(result.phase, "disabled");
    assert.equal(f.active.size, 0);
    assert.deepEqual(fs.readFileSync(f.location.authFile), f.auth);
    assert.equal(state(f.env).injected, false);
    assert.equal(fs.existsSync(f.journalFile), false);
  });
}

test("closing continues on failures and resumes only unfinished cleanup after restart", async (t) => {
  const f = fixture(t);
  await f.create().execute("enable");
  f.faults.add("-launch env");
  const result = await f.create().execute("disable");
  assert.equal(result.phase, "disabling");
  assert.deepEqual(result.pending, ["launch env"]);
  assert.equal(state(f.env).enabled, false);
  assert.deepEqual(fs.readFileSync(f.location.authFile), f.auth);
  f.events.length = 0;
  f.faults.clear();
  assert.equal((await f.create().execute("recover")).phase, "disabled");
  assert.deepEqual(f.events, ["-launch env"]);
});

test("interrupted enable rolls back exactly the journaled steps; restores auth bytes", async (t) => {
  const f = fixture(t);
  enableVirtualAuth(f.location);
  fs.mkdirSync(f.location.magpieDir, { recursive: true });
  fs.writeFileSync(f.journalFile, JSON.stringify({ phase: "enabling", pending: ["virtual login", "certificate"] }));
  f.active.add("daemon"); // independently running before enable
  const result = await f.create().execute("recover");
  assert.equal(result.phase, "disabled");
  assert.deepEqual(f.events, ["-certificate", "-virtual login"]);
  assert.equal(f.active.has("daemon"), true);
  assert.deepEqual(fs.readFileSync(f.location.authFile), f.auth);
});

test("startup recovery preserves already successful configuration and reports missing dependency", async (t) => {
  const f = fixture(t);
  await f.create().execute("enable");
  f.events.length = 0;
  f.active.delete("daemon");
  f.faults.add("+daemon");
  const result = await f.create().execute("recover");
  assert.equal(result.phase, "recovering");
  assert.equal(state(f.env).enabled, true);
  assert.equal(state(f.env).injected, true);
  assert.deepEqual(f.events, ["+daemon"]);
  f.faults.clear();
  f.active.delete("daemon");
  assert.equal((await f.create().execute("recover")).phase, "enabled");
});

test("CDP failure is reported independently of successful injection", async (t) => {
  const f = fixture(t);
  f.faults.add("+takeover");
  const result = await f.create().execute("enable");
  assert.equal(result.phase, "enabled");
  assert.match(result.lastError, /takeover/);
  assert.equal(state(f.env).injected, true);
});

test("a clean disabled startup leaves an independent daemon alone", async (t) => {
  const f = fixture(t);
  f.active.add("daemon");
  assert.equal((await f.create().execute("recover")).phase, "disabled");
  assert.deepEqual(f.events, []);
});
