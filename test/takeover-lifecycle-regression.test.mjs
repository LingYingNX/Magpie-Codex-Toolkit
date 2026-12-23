import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { createTakeover } from "../lib/takeover.mjs";
import { createGitBadgePoller } from "../lib/git-badge.mjs";

function fakeCdp() {
  const sockets = [];
  const calls = [];
  let nextSession = 0;
  const fixture = { sockets, calls, target: "t1", active: false, payloadPresent: false, intercept: null };
  class Socket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    reply(command, body) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: command.id, sessionId: command.sessionId, ...body }) }));
    }
    send(raw) {
      const command = JSON.parse(raw);
      calls.push(command);
      queueMicrotask(() => {
        if (fixture.intercept?.(command, this)) return;
        let result = {};
        if (command.method === "Target.getTargets") result = { targetInfos: [{ targetId: fixture.target, type: "page", url: "app://-/index.html" }] };
        if (command.method === "Target.attachToTarget") result = { sessionId: `s${++nextSession}` };
        if (command.method === "Page.addScriptToEvaluateOnNewDocument") result = { identifier: `hook-${command.sessionId}` };
        if (command.method === "Runtime.evaluate") {
          if (command.params.expression.startsWith("Boolean(")) result = { result: { value: command.params.expression.includes("status") ? fixture.active : fixture.payloadPresent || fixture.active } };
          else if (command.params.expression.endsWith(".stop()")) fixture.active = false;
          else if (!command.params.returnByValue) { fixture.active = true; fixture.payloadPresent = true; }
          else result = { result: { value: "{}" } };
        }
        if (command.method === "Page.reload" && !fixture.active) fixture.payloadPresent = false;
        this.reply(command, { result });
      });
    }
    close() {
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
  }
  fixture.options = { WebSocket: Socket, fetch: async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: "ws://fake" }) }), intervalMs: 15, callTimeoutMs: 100 };
  return fixture;
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await pause(10);
  }
  assert.fail("condition timed out");
}

const methods = (fixture) => fixture.calls.map((call) => call.method);

test("reload waits for a ready session, deduplicates concurrent calls, and stop unregisters before refreshing", async () => {
  const fixture = fakeCdp();
  const takeover = createTakeover(fixture.options);
  takeover.start();
  const results = await Promise.all([takeover.reload(), takeover.reload()]);
  assert.deepEqual(results, [true, false]);
  assert.equal(takeover.status().attachCount, 1);
  assert.equal(await takeover.reload(), false);
  const before = fixture.calls.length;
  assert.equal((await takeover.stop({ reload: true })).lastError, null);
  assert.deepEqual(methods(fixture).slice(before), ["Page.removeScriptToEvaluateOnNewDocument", "Runtime.evaluate", "Page.reload", "Target.detachFromTarget"]);
  assert.equal(fixture.calls[before].params.identifier, "hook-s1");
  assert.equal(takeover.status().reloadCount, 2);
  assert.equal(fixture.sockets.length, 1);
  await takeover.stop({ reload: true });
  assert.equal(takeover.status().reloadCount, 2);
});

test("failed injection never publishes a ready session; reconnect registers once for its new session", async () => {
  const fixture = fakeCdp();
  fixture.intercept = (command, socket) => {
    if (command.method === "Page.enable" && command.sessionId === "s1") {
      socket.reply(command, { error: { message: "enable rejected" } });
      return true;
    }
  };
  const takeover = createTakeover(fixture.options);
  try {
    takeover.start();
    await until(() => takeover.status().sessionGeneration === 1);
    assert.equal(fixture.sockets.length, 2);
    assert.equal(takeover.status().lastError, null);
    assert.deepEqual(fixture.calls.filter(c => c.method === "Page.addScriptToEvaluateOnNewDocument").map(c => c.sessionId), ["s2"]);
    fixture.intercept = (command, socket) => {
      if (command.params.expression === "throw") {
        socket.reply(command, { result: { exceptionDetails: { text: "Uncaught", exception: { description: "exploded" } } } });
        return true;
      }
    };
    assert.equal((await takeover.pushExpression("throw")).error.message, "exploded");
    fixture.sockets[0].dispatchEvent(new Event("close"));
    assert.equal(takeover.status().sessionGeneration, 1);
    fixture.target = "t2";
    await until(() => takeover.status().targetId === "t2");
    assert.equal(fixture.sockets.length, 2);
    assert.equal(takeover.status().sessionGeneration, 2);
  } finally { await takeover.stop(); }
});

test("stop during registration leaves no late injection and start creates a separate session", async () => {
  const fixture = fakeCdp();
  let delayed;
  fixture.intercept = (command, socket) => {
    if (command.method === "Page.addScriptToEvaluateOnNewDocument" && command.sessionId === "s1") {
      delayed = () => socket.reply(command, { result: { identifier: "first-hook" } });
      return true;
    }
  };
  const takeover = createTakeover(fixture.options);
  takeover.start();
  await until(() => delayed);
  const stopping = takeover.stop({ reload: true });
  takeover.start();
  delayed();
  await stopping;
  await until(() => takeover.status().sessionGeneration !== null);
  assert.equal(fixture.sockets.length, 2);
  assert.equal(fixture.calls.filter(c => c.sessionId === "s1" && c.method === "Runtime.evaluate" && !c.params.expression.endsWith(".stop()")).length, 0);
  assert.ok(fixture.calls.some(c => c.method === "Page.removeScriptToEvaluateOnNewDocument" && c.params.identifier === "first-hook"));
  await takeover.stop();
});

test("journal recovery only refreshes a page with a live payload; cleanup failure is retryable", async () => {
  const fixture = fakeCdp();
  let takeover = createTakeover(fixture.options);
  assert.equal((await takeover.stop({ reload: true })).lastError, null);
  assert.equal(methods(fixture).includes("Page.reload"), false);
  fixture.active = true;
  takeover = createTakeover(fixture.options);
  assert.equal((await takeover.stop({ reload: true })).lastError, null);
  assert.equal(methods(fixture).filter(m => m === "Page.reload").length, 1);
  assert.equal(methods(fixture).includes("Page.addScriptToEvaluateOnNewDocument"), false);
  takeover = createTakeover(fixture.options);
  takeover.start();
  await until(() => takeover.status().sessionGeneration !== null);
  fixture.intercept = (command, socket) => {
    if (command.method === "Page.removeScriptToEvaluateOnNewDocument") {
      socket.reply(command, { error: { message: "removal rejected" } });
      return true;
    }
  };
  assert.match((await takeover.stop({ reload: true })).lastError, /removal rejected/);
  fixture.intercept = null;
  assert.equal(fixture.active, false);
  assert.equal(fixture.payloadPresent, true);
  assert.equal((await takeover.stop({ reload: true })).lastError, null);
  assert.equal(takeover.status().reloadCount, 1);
});

test("git badge drops delayed stats from stopped or replaced takeover sessions", async () => {
  let sessionGeneration = 1;
  let finishStats;
  const pushed = [];
  const poller = createGitBadgePoller({
    takeover: { status: () => ({ sessionGeneration }), async pushExpression(expression) { pushed.push(expression); return {}; } },
    detect: async () => "repo", intervalMs: 60000,
    repoStats: () => new Promise(resolve => { finishStats = resolve; })
  });
  poller.start();
  await until(() => finishStats);
  sessionGeneration = 2;
  finishStats({ additions: 9 });
  await pause(15);
  poller.stop();
  assert.deepEqual(pushed, []);
  finishStats = null;
  poller.start();
  await until(() => finishStats);
  poller.stop();
  finishStats({ additions: 12 });
  await pause(15);
  assert.deepEqual(pushed, []);
});

test("never-injected offline stop succeeds and a failed Page.reload is visible and retryable", async () => {
  const idle = createTakeover({ fetch: async () => { throw new Error("not listening"); } });
  assert.equal((await idle.stop({ reload: true })).lastError, null);
  const fixture = fakeCdp();
  const takeover = createTakeover(fixture.options);
  takeover.start();
  await until(() => takeover.status().sessionGeneration !== null);
  fixture.intercept = (command, socket) => {
    if (command.method === "Page.reload") {
      socket.reply(command, { error: { message: "reload rejected" } });
      return true;
    }
  };
  assert.equal(await takeover.reload(), false);
  assert.match(takeover.status().lastError, /reload rejected/);
  assert.match((await takeover.stop({ reload: true })).lastError, /reload rejected/);
  fixture.intercept = null;
  assert.equal((await takeover.stop({ reload: true })).lastError, null);
  assert.equal(takeover.status().reloadCount, 1);
});
