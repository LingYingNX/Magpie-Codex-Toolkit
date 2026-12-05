import assert from "node:assert/strict";
import test from "node:test";

import { resolvePort, runSteps } from "../index.mjs";
import { normalizeValue, patchCodexConfig, restoreManagedConfig } from "../lib/toml.mjs";
import { daemonListening, daemonStatus } from "../lib/chatgpt-compat.mjs";
import { evictStalePanelProcesses, uiServiceStatus, PANEL_PORT } from "../lib/ui-service.mjs";

const GATEWAY = "http://127.0.0.1:3425";
const MODEL = "group/dp";

test("resolvePort：插件选项优先，非法值回落面板默认端口", () => {
  assert.equal(resolvePort(undefined), PANEL_PORT);
  assert.equal(resolvePort({}), PANEL_PORT);
  assert.equal(resolvePort({ port: 4499 }), 4499);
  assert.equal(resolvePort({ port: "4500" }), 4500);
  for (const bad of [0, -1, 65536, "abc", null]) {
    assert.equal(resolvePort({ port: bad }), PANEL_PORT, "非法端口应回落：" + String(bad));
  }
});

test("daemonListening 只认端口占用者，不看心跳文件", () => {
  assert.equal(daemonListening(59), false, "关闭的端口不能算在跑");
  const status = daemonStatus();
  assert.equal(typeof status.listening, "boolean");
  assert.equal(status.listening, daemonListening(status.port));
  assert.equal(status.running, status.listening, "running 必须同时要求心跳与端口，不能只看心跳");
});

test("evictStalePanelProcesses 的 dryRun 不杀进程", async () => {
  const result = await evictStalePanelProcesses({ dryRun: true });
  assert.deepEqual(result.killed, []);
  assert.ok(Array.isArray(result.matched));
  for (const pid of result.matched) assert.ok(Number.isInteger(pid) && pid > 0);
});

test("runSteps：默认失败继续并收集错误，collector 记耗时，stopOnError 立即抛", async () => {
  const collector = [];
  const errors = await runSteps([
    ["a", async () => {}],
    ["b", async () => { throw new Error("boom"); }],
    ["c", async () => {}]
  ], { collector });
  assert.deepEqual(errors, ["b: boom"]);
  assert.deepEqual(collector.map((s) => s.label), ["a", "b", "c"], "失败也要继续跑完并逐条记录");
  assert.equal(collector[1].error, "boom");
  assert.equal(collector[0].error, null);

  await assert.rejects(
    runSteps([["x", async () => { throw new Error("stop"); }], ["y", async () => {}]], { stopOnError: true }),
    /stop/
  );
});

test("normalizeValue：内联表重排后仍视为同一个值", () => {
  const a = normalizeValue('{ "x-openai-actor-authorization" = "magpie" }');
  const b = normalizeValue('{"x-openai-actor-authorization"="magpie"}');
  assert.equal(a, b);
  assert.notEqual(normalizeValue('{ "remote_compaction" = "v2" }'), a);
  assert.equal(normalizeValue('"magpie"'), '"magpie"');
});

test("回归：Codex 把内联表重排后，关闭仍能还原干净", () => {
  const original = 'model = "gpt-5"\n';
  const injected = patchCodexConfig(original, GATEWAY, MODEL);
  assert.match(injected, /x-openai-actor-authorization/);

  // 模拟 Codex 自己重写文件：去掉多余空格、调换内联表里的书写风格
  const reformatted = injected
    .replace('{ "x-openai-actor-authorization" = "magpie" }', '{"x-openai-actor-authorization"="magpie"}')
    .replace('{ "remote_compaction" = "v2" }', '{"remote_compaction"="v2"}');
  assert.notEqual(reformatted, injected, "测试前提：文件确实被改写过");

  const restored = restoreManagedConfig(reformatted, original, GATEWAY, MODEL);
  assert.doesNotMatch(restored, /x-openai-actor-authorization/, "重排后的内联表也必须被清掉");
  assert.doesNotMatch(restored, /remote_compaction/);
  assert.doesNotMatch(restored, /model_provider\s*=\s*"magpie"/);
  assert.match(restored, /model = "gpt-5"/, "用户原来的 model 要回来");
});

test("写入与还原共用同一张表：patch 出来的每个托管键都能被 restore 清掉", () => {
  const original = 'approval_policy = "never"\nmodel = "gpt-5"\n';
  const injected = patchCodexConfig(original, GATEWAY, MODEL);
  const restored = restoreManagedConfig(injected, original, GATEWAY, MODEL);
  // 用户已有的 approval_policy 不能被覆盖
  assert.match(injected, /approval_policy = "never"/, "ensureTopLevel 不许覆盖用户值");
  assert.doesNotMatch(restored, /model_provider/, "restore 后不该残留 managed 顶层键");
  assert.doesNotMatch(restored, /\[model_providers\.magpie\]/, "空的自建段应被移除");
  assert.match(restored, /approval_policy = "never"/);
});

test("uiServiceStatus 暴露入口路径，便于判断任务指向哪份安装", () => {
  const status = uiServiceStatus();
  assert.equal(status.port, PANEL_PORT);
  assert.match(status.entry, /index\.mjs$/);
});