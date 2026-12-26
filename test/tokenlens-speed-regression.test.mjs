import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import { readThreadTelemetry } from "../hosts/tokenlens/standalone/rollout-history.mjs";

// Execute the production closure up to its DOM installation, exposing only the functions under test.
function loadTokenLens(previousRuntime, document = { documentElement: { lang: "zh" }, hidden: false, querySelectorAll: () => [] }) {
  const source = fs.readFileSync(new URL("../hosts/tokenlens/tokenlens.js", import.meta.url), "utf8");
  const install = source.indexOf("\n  codexPlusUsageInstallStyle();");
  assert.ok(install > 0);
  const context = vm.createContext({ window: { __codexPlusThroughputStatusLineRuntime: previousRuntime }, document });
  vm.runInContext(source.slice(0, install) + `
    globalThis.testApi = {
      create: codexPlusUsageCreateTurn, event: codexPlusUsageApplyEvent,
      snapshot: codexPlusUsageTurnSnapshot, display: codexPlusUsageDisplaySpeed,
      visible: (turn, item, units, at, han = units) =>
        codexPlusUsageRecordVisibleOutput(turn, item, { units, han }, at),
      visibleTokens: codexPlusUsageVisibleTokens,
      sampleVisible: codexPlusUsageSampleVisibleOutput,
      chartScale: codexPlusUsageChartScale, chartMax: codexPlusUsageChartAxisMax,
      attribution: codexPlusUsageAttributionFromMagpieRows,
      seed: codexPlusUsageSeedHistoryTurn, state: codexPlusUsageState,
      version: codexPlusUsageVersion, speedText: codexPlusUsageSpeedText,
      speedHint: codexPlusUsageSpeedHint, text: codexPlusUsageText,
    };
  })();`, context);
  return context.testApi;
}

const usage = (output, input = 100) => ({ inputTokens: input, outputTokens: output, cachedInputTokens: 0, totalTokens: output + input });
function notify(api, turn, at, output, cumulativeOutput, input = 100, cumulativeInput = 100) {
  api.event(turn, "thread/tokenUsage/updated", { tokenUsage: { last: usage(output, input), total: usage(cumulativeOutput, cumulativeInput) } }, at);
}
function delta(api, turn, at) {
  api.event(turn, "item/agentMessage/delta", { delta: "output" }, at);
}
function start(api, turn) {
  api.event(turn, "turn/started", {}, 1000);
}

test("valid >400 estimates are displayed uncapped and usage notification delay is excluded", () => {
  const api = loadTokenLens();
  const turn = api.create("thread-a", "turn-1", 1000);
  start(api, turn);
  delta(api, turn, 2000);
  delta(api, turn, 4000);
  api.event(turn, "item/completed", { item: { type: "agentMessage" } }, 5000);
  notify(api, turn, 8000, 1200, 1200);
  const snapshot = api.snapshot(turn, 9000);
  assert.equal(snapshot.speed, 600);
  assert.equal(snapshot.averageSpeed, 600);
  assert.equal(api.display(snapshot.speed), "≈600");
  assert.equal(snapshot.decodeMs, 2000);
});

test("missing and batched delta timing cannot borrow another call's denominator or report 400", () => {
  const api = loadTokenLens();
  const turn = api.create("thread-b", "turn-2", 1000);
  start(api, turn);
  notify(api, turn, 2000, 1500, 1500);
  assert.equal(api.display(api.snapshot(turn, 2000).speed), "--");
  delta(api, turn, 3000);
  delta(api, turn, 5000);
  notify(api, turn, 7000, 200, 1700, 100, 200);
  assert.equal(api.snapshot(turn, 7000).speed, 100);
  delta(api, turn, 8000);
  notify(api, turn, 8001, 1800, 3500, 100, 300);
  assert.equal(api.snapshot(turn, 8001).speed, null);
  assert.equal(api.snapshot(turn, 8001).averageSpeed, 100);
  assert.equal(turn.settledCalls.length, 1);
});

test("cumulative jump, missing last, duplicate, and history-only samples cannot inflate measured call speed", () => {
  const api = loadTokenLens();
  const turn = api.create("thread-c", "turn-3", 1000);
  start(api, turn);
  notify(api, turn, 2000, 100, 100);
  delta(api, turn, 3000);
  delta(api, turn, 5000);
  notify(api, turn, 6000, 100, 900, 100, 300);
  assert.equal(api.snapshot(turn, 6000).speed, null);
  delta(api, turn, 7000);
  delta(api, turn, 9000);
  notify(api, turn, 9500, 100, 900, 100, 300); // Replay: preserve current candidate.
  notify(api, turn, 10000, 200, 1100, 100, 400);
  assert.equal(api.snapshot(turn, 10000).speed, 100);
  delta(api, turn, 11000);
  delta(api, turn, 13000);
  api.event(turn, "thread/tokenUsage/updated", { tokenUsage: { total: usage(1400, 500) } }, 14000);
  assert.equal(api.snapshot(turn, 14000).speed, null);
  const historyTurn = api.create("thread-d", "turn-4", 1000);
  historyTurn.outputTokens = 50000;
  historyTurn.completedAt = 2000;
  assert.equal(api.display(api.snapshot(historyTurn, 2000).speed), "--");
});

test("tool execution and message completion delay do not inflate or shrink delta duration; average is duration weighted", () => {
  const api = loadTokenLens();
  const turn = api.create("thread-e", "turn-5", 1000);
  start(api, turn);
  delta(api, turn, 2000);
  delta(api, turn, 4000);
  api.event(turn, "item/started", { item: { type: "commandExecution", id: "tool" } }, 7000);
  notify(api, turn, 9000, 200, 200);
  api.event(turn, "item/completed", { item: { type: "commandExecution", id: "tool" } }, 15000);
  delta(api, turn, 16000);
  delta(api, turn, 20000);
  notify(api, turn, 21000, 1200, 1400, 100, 200);
  const snapshot = api.snapshot(turn, 21000);
  assert.equal(snapshot.speed, 300);
  assert.equal(snapshot.averageSpeed, 1400 / 6);
  assert.equal(snapshot.decodeMs, 6000);
  assert.equal(snapshot.toolMs, 8000);
});

test("missing timing keeps speed unavailable even after a complete turn with tool waits", () => {
  const api = loadTokenLens();
  const turn = api.create("thread-wall", "turn-wall", 1000);
  start(api, turn);
  notify(api, turn, 4000, 600, 600);
  assert.equal(api.snapshot(turn, 4000).speed, null);
  api.event(turn, "item/started", { item: { type: "commandExecution", id: "tool" } }, 5000);
  api.event(turn, "item/completed", { item: { type: "commandExecution", id: "tool" } }, 9000);
  notify(api, turn, 10000, 900, 1500, 100, 200);
  api.event(turn, "turn/completed", { turn: { durationMs: 10000, status: "completed" } }, 11000);
  const snapshot = api.snapshot(turn, 11000);
  assert.equal(snapshot.speed, null);
  assert.equal(snapshot.speedSource, null);
  assert.equal(api.speedText(snapshot, api.text()), "-- tok/s");
  assert.equal(snapshot.averageSpeed, null);
});

test("visible output updates live and average speed before usage settles", () => {
  const api = loadTokenLens();
  const turn = api.create("visible-thread", "turn-1", 1000);
  start(api, turn);
  assert.equal(api.visibleTokens("海边 abcd").units, 3);
  api.visible(turn, "item-1", 50, 2000);
  api.visible(turn, "item-1", 90, 3000);
  api.visible(turn, "item-1", 150, 4000);
  let snapshot = api.snapshot(turn, 4000);
  assert.equal(snapshot.completed, false);
  assert.equal(snapshot.speedSource, "visible");
  assert.equal(snapshot.speed, 37);
  assert.equal(snapshot.averageSpeed, 37);
  assert.equal(api.speedText(snapshot, api.text()), "≈37 tok/s");
  assert.equal(snapshot.averageSource, "visible");
  api.visible(turn, "item-1", 150, 8000);
  assert.equal(api.snapshot(turn, 8000).speed, null);
  api.visible(turn, "item-1", 450, 9000);
  assert.equal(api.snapshot(turn, 9000).speed, null, "a batch after a gap starts a new baseline");
  api.visible(turn, "item-1", 480, 10000);
  snapshot = api.snapshot(turn, 10000);
  assert.equal(snapshot.speed, 22.2);
  assert.equal(snapshot.averageSpeed, 130 * 0.74 / 3);
  const next = api.create("visible-thread", "turn-2", 11000);
  assert.equal(api.snapshot(next, 11000).averageSpeed, null);
});

test("visible reply sampling matches current Codex DOM without a turn attribute", () => {
  let text = "这是用于测量吞吐速度的中文回复正文。";
  const item = {
    getAttribute: (name) => name === "data-response-update-thread" ? "dom-thread" : null,
  };
  const markdown = {
    get textContent() { return text; },
    getClientRects: () => [{}],
    closest: (selector) => selector.includes("data-response-update-host") ? item
      : selector === "[data-response-update-item]" ? { getAttribute: () => "message-1" } : null,
  };
  const document = {
    documentElement: { lang: "zh" },
    hidden: false,
    querySelectorAll: (selector) => selector.includes("assistant-message") ? [markdown] : [],
  };
  const api = loadTokenLens(undefined, document);
  const turn = api.create("dom-thread", "turn-dom", 1000);
  api.sampleVisible(turn, 2000);
  text += "。".repeat(200);
  api.sampleVisible(turn, 4000);
  api.event(turn, "turn/completed", { turn: { durationMs: 3000, status: "completed" } }, 4000);
  const snapshot = api.snapshot(turn, 4000);
  assert.equal(snapshot.completed, true);
  assert.equal(snapshot.speedSource, "visible");
  assert.ok(snapshot.speed > 0);
});

test("a tool breaks the output window without resetting the current turn average", () => {
  const api = loadTokenLens();
  const turn = api.create("tool-thread", "turn-1", 1000);
  start(api, turn);
  api.visible(turn, "text-1", 100, 2000, 0);
  api.visible(turn, "text-1", 175, 3000, 0);
  assert.equal(api.snapshot(turn, 3000).averageSpeed, 81);
  api.event(turn, "item/started", { item: { type: "commandExecution", id: "tool" } }, 3100);
  assert.equal(api.snapshot(turn, 3200).speed, null);
  assert.equal(api.snapshot(turn, 3200).averageSpeed, 81);
  api.event(turn, "item/completed", { item: { type: "commandExecution", id: "tool" } }, 4200);
  api.visible(turn, "text-2", 50, 4500, 0);
  api.visible(turn, "text-2", 150, 5500, 0);
  assert.equal(api.snapshot(turn, 5500).speed, 108);
  assert.equal(api.snapshot(turn, 5500).averageSpeed, 94.5);
  const next = api.create("tool-thread", "turn-2", 6000);
  assert.equal(api.snapshot(next, 6000).averageSpeed, null);
});

test("rollout context, measured text speed and merged tool intervals reconcile on completion", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokenlens-telemetry-"));
  const file = path.join(home, "rollout-thread-telemetry.jsonl");
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(home); });
  const scope = { turn_id: "turn-one", thread_id: "thread-telemetry" };
  const event = (type, fields, at) => ({
    type: "event_msg", timestamp: new Date(at).toISOString(), payload: { ...scope, type, ...fields },
  });
  const item = (type, id, start, end, extra = {}) => event("item_completed", {
    started_at_ms: start, completed_at_ms: end, item: { type, id, ...extra },
  }, end);
  const entries = [
    item("CommandExecution", "a", 1000, 4000), item("McpToolCall", "b", 2000, 5000),
    item("AgentMessage", "text", 6000, 9000, { content: [{ text: "字".repeat(300) }] }),
    { type: "token_usage_record", timestamp: new Date(9001).toISOString(), payload: {
      ...scope, response_id: "response", usage: { input_tokens: 6000, output_tokens: 260, reasoning_output_tokens: 20, total_tokens: 6260 },
    } },
    event("token_count", { info: { model_context_window: 20000, last_token_usage: { total_tokens: 6260 },
      total_token_usage: { total_tokens: 90000 } } }, 9002),
    event("task_complete", {}, 9003),
    item("AgentMessage", "mixed", 10000, 12000, { content: [{ text: "text ".repeat(80) }] }),
    { type: "response_item", timestamp: new Date(12001).toISOString(), payload: { type: "function_call" } },
    { type: "token_usage_record", timestamp: new Date(12002).toISOString(), payload: {
      ...scope, response_id: "mixed-response", usage: { output_tokens: 160, reasoning_output_tokens: 0, total_tokens: 160 },
    } },
  ];
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
  const data = await readThreadTelemetry("thread-telemetry", { sessionsRoot: home });
  assert.equal(data.context.total_tokens, 6260);
  assert.equal(data.context.context_window, 20000);
  assert.equal(data.turns["turn-one"].speeds.length, 1);
  assert.equal((await readThreadTelemetry("other-thread", { sessionsRoot: home })).context, null);
  const api = loadTokenLens();
  api.state.historyThreadId = "thread-telemetry";
  api.state.historyTimings = data.turns;
  const turn = api.create("thread-telemetry", "turn-one", 1000);
  turn.completedAt = 9003;
  let snapshot = api.snapshot(turn, 9003);
  assert.equal(snapshot.toolMs, 4000);
  assert.equal(snapshot.speed, 80);
  assert.equal(snapshot.averageSpeed, 80);
  const active = api.create("thread-telemetry", "turn-two", 10000);
  start(api, active);
  assert.equal(api.snapshot(active, 10000).averageSpeed, null);
  api.event(active, "item/started", { item: { type: "commandExecution", id: "c" } }, 10100);
  active.recordedTools.set("c", { id: "c", type: "CommandExecution", start: 10100, end: 10800 });
  api.event(active, "hook/started", { run: { id: "hook" } }, 10800);
  api.event(active, "hook/completed", { run: { id: "hook", durationMs: 100 } }, 10900);
  assert.equal(api.snapshot(active, 12000).toolMs, 700);
  assert.equal(api.snapshot(active, 12000).toolDetails.find((detail) => detail.categoryKey === "hook").durationMs, 100);
  api.visible(active, "text", 50, 11000);
  api.visible(active, "text", 200, 12000);
  snapshot = api.snapshot(active, 12000);
  assert.equal(snapshot.speed, 120);
  assert.equal(snapshot.averageSpeed, 120);
});

test("chart scale includes older visible spikes and attribution retains unknown roles", () => {
  const api = loadTokenLens();
  const chart = [{ tokens: 345769 }, ...Array.from({ length: 25 }, () => ({ tokens: 55000 }))];
  assert.equal(api.chartScale(api.chartMax(chart)).top, 400000);
  const attribution = api.attribution([
    { route_id: 1, session_role: "main", model: "model", in: 10, out: 20 },
    { route_id: 2, session_role: "unknown", model: "model", cache_read: 150, out: 3 },
    { route_id: 2, session_role: "unknown", model: "model", cache_read: 150, out: 3 },
  ], "thread-one");
  assert.equal(attribution.rows.find((row) => row.role === "unknown").total, 153);
});

test("a newly attached TokenLens disposes the previous runtime before installing its sync hook", () => {
  let disposed = 0;
  const api = loadTokenLens({ version: 52, dispose() { disposed++; } });
  assert.equal(disposed, 1);
  assert.equal(api.version, 54);
});

test("standalone host activates the current version over a styled older runtime and skips the matching version", async () => {
  const source = fs.readFileSync(new URL("../hosts/tokenlens/standalone/tokenlens-host.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function activate(cdp)");
  const end = source.indexOf("\nasync function main()", start);
  assert.ok(start >= 0 && end > start);
  const plugin = fs.readFileSync(new URL("../hosts/tokenlens/tokenlens.js", import.meta.url), "utf8");
  const adapter = fs.readFileSync(new URL("../hosts/tokenlens/standalone/tokenlens-host-adapter.js", import.meta.url), "utf8");
  const sandbox = vm.createContext({ readFile: async (file) => file === "plugin" ? plugin : adapter, pluginPath: "plugin", adapterPath: "adapter", log() {} });
  const activate = vm.runInContext(source.slice(start, end) + "\nactivate", sandbox);
  const queries = [];
  const cdp = { async evaluate(expression) {
    queries.push(expression);
    if (queries.length === 1) return { runtime: true, version: 52, style: true };
  } };
  assert.equal(await activate(cdp), true);
  assert.match(queries[0], /__codexPlusThroughputStatusLineRuntime\?\.version/);
  assert.equal(queries[1], adapter + "\n" + plugin);
  queries.length = 0;
  cdp.evaluate = async (expression) => { queries.push(expression); return { runtime: true, version: 54, style: true }; };
  assert.equal(await activate(cdp), false);
  assert.equal(queries.length, 1);
});

test("late usage spanning a tool boundary and the next call cannot pair with both calls' deltas", () => {
  const api = loadTokenLens();
  const turn = api.create("thread-late", "turn-late", 1000);
  start(api, turn);
  delta(api, turn, 2000);
  delta(api, turn, 4000);
  api.event(turn, "item/started", { item: { type: "commandExecution", id: "tool" } }, 5000);
  api.event(turn, "item/completed", { item: { type: "commandExecution", id: "tool" } }, 7000);
  delta(api, turn, 8000);
  delta(api, turn, 10000);
  notify(api, turn, 12000, 1000, 1000);
  assert.equal(api.snapshot(turn, 12000).speed, null);
  assert.equal(turn.settledCalls.length, 0);
});
