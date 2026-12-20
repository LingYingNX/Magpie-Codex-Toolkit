import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { parseShortstat, parsePorcelain, badgeExpression, repoStats, createGitBadgePoller, DETECT_REPO_EXPRESSION } from "../lib/git-badge.mjs";

// Codex 给子进程注入 GIT_CONFIG_COUNT + GIT_CONFIG_VALUE_n 却不注入 KEY_n，
// 继承下来任何 git 命令都会直接报 “missing config key”。测试里清掉再起临时仓库。
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete process.env[key];
}

test("parseShortstat 提取增减行数，空输出归零", () => {
  assert.deepEqual(parseShortstat(" 4 files changed, 34 insertions(+), 6 deletions(-)"), { additions: 34, deletions: 6 });
  assert.deepEqual(parseShortstat(" 1 file changed, 2 insertions(+)"), { additions: 2, deletions: 0 });
  assert.deepEqual(parseShortstat(" 1 file changed, 1 deletion(-)"), { additions: 0, deletions: 1 });
  assert.deepEqual(parseShortstat(""), { additions: 0, deletions: 0 });
  assert.deepEqual(parseShortstat(null), { additions: 0, deletions: 0 });
});

test("parsePorcelain 区分已跟踪改动与未跟踪文件", () => {
  const text = " M a.mjs\nM  b.mjs\n?? new/\n?? x.png\n";
  assert.deepEqual(parsePorcelain(text), { tracked: 2, untracked: 2, files: 4 });
  assert.deepEqual(parsePorcelain(""), { tracked: 0, untracked: 0, files: 0 });
});

test("badgeExpression 生成可注入的更新调用，null 表示隐藏", () => {
  const expr = badgeExpression({ additions: 3, deletions: 1, files: 2 });
  assert.match(expr, /__codexToolboxGitBadge&&window\.__codexToolboxGitBadge\.update\(/);
  assert.ok(expr.includes('"additions":3'));
  assert.ok(badgeExpression(null).endsWith("update(null)"));
});

test("DETECT_REPO_EXPRESSION 是只读表达式，不触发请求", () => {
  assert.ok(!/\.fetchQuery\(|\.invalidateQueries\(|\.fetch\(/.test(DETECT_REPO_EXPRESSION));
  assert.ok(DETECT_REPO_EXPRESSION.includes("getQueryCache"));
});

test("repoStats 在真实临时仓库上给出工作区增减与未提交数", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctgb-"));
  try {
    const g = (args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    g(["init", "-q", "-b", "main"]);
    g(["config", "user.email", "t@t"]);
    g(["config", "user.name", "t"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    g(["add", "."]);
    g(["commit", "-q", "-m", "init"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "x\n");
    return repoStats(dir).then((stats) => {
      assert.equal(stats.branch, "main");
      assert.equal(stats.additions, 2);
      assert.equal(stats.deletions, 0);
      assert.equal(stats.tracked, 1);
      assert.equal(stats.untracked, 1);
      assert.equal(stats.files, 2);
      assert.equal(stats.upstream, null);
    }).finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
});

test("repoStats 对非仓库目录返回 null", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctgb-none-"));
  try {
    assert.equal(await repoStats(dir), null);
    assert.equal(await repoStats(null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("poller 经 takeover.pushExpression 推送，stop 后不再推送", async () => {
  const pushed = [];
  const fakeTakeover = {
    async pushExpression(expr) { pushed.push(expr); return { result: { result: { value: "E:\\repo" } } }; }
  };
  const poller = createGitBadgePoller({
    takeover: fakeTakeover,
    intervalMs: 60000,
    detect: async () => "E:\\repo",
    repoStats: async () => ({ additions: 5, deletions: 2, files: 3, repo: "E:\\repo", branch: "main" })
  });
  poller.start();
  await new Promise((r) => setTimeout(r, 50));
  poller.stop();
  const count = pushed.length;
  assert.ok(count >= 1, "应至少推送一次");
  assert.ok(pushed.some((e) => e.includes('"additions":5')));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(pushed.length, count, "stop 后不得再推送");
});
