import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { start } from "../index.mjs";
import { createPanelSwitches } from "../lib/panel-switches.mjs";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("four panel routes share authorization, desired-state toggling, errors and busy lock", async (t) => {
  const states = Object.fromEntries(["inject", "skin", "dashboard", "slash"].map((name) => [name, { enabled: false, running: false }]));
  states.skin.enabled = true; // crashed, but user still wants it on
  let release;
  let entering;
  const entered = new Promise((resolve) => { entering = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const adapters = Object.fromEntries(Object.keys(states).map((name) => [name, {
    status: () => states[name],
    async set(enabled) {
      calls.push([name, enabled]);
      if (name === "inject") { entering(); await gate; }
      if (name === "slash") throw new Error("卸载失败");
      states[name].enabled = enabled;
      return states[name];
    }
  }]));
  const controller = createPanelSwitches({ adapters, recover: {} });
  const port = await freePort();
  const handle = await start({ port, switches: { controller, snapshot: () => ({}) } });
  t.after(() => { release(); handle.close(); });
  const base = "http://127.0.0.1:" + port;
  const html = await (await fetch(base)).text();
  const token = html.match(/\/api\/inject\?token=([^"]+)/)[1];
  const call = (route, tokenValue = token, headers = { accept: "application/json" }) =>
    fetch(base + route + "?token=" + tokenValue, { headers });
  assert.equal((await call("/api/host/skin", "bad")).status, 403);
  assert.equal((await call("/api/host/skin", "bad", { "sec-fetch-site": "cross-site" })).status, 403);
  const injection = call("/api/inject");
  await entered;
  assert.equal((await call("/api/host/dashboard")).status, 409);
  assert.equal((await call("/api/host/skin", token, { accept: "text/html" })).status, 409);
  release();
  assert.equal((await injection).status, 200);
  assert.equal((await call("/api/host/skin")).status, 200);
  assert.deepEqual(calls[1], ["skin", false]);
  assert.equal((await call("/api/host/slash")).status, 500);
  assert.equal((await call("/api/host/dashboard")).status, 200);
  const result = await (await call("/api/state")).json();
  assert.equal(result.switches.slash.lastError, "卸载失败");
  assert.equal(result.busy, null);
  assert.match(await (await fetch(base)).text(), /卸载失败/);
});
