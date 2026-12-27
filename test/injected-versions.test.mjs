import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { snapshot } from "../tools/stamp-injected-versions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("注入渲染器改了源码或版本，必须抬 VERSION 并更新基线", () => {
  const expected = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "injected-versions.json"), "utf8"));
  assert.deepEqual(
    snapshot(),
    expected,
    "注入渲染器源码或版本变了：先抬对应文件里的 VERSION，再运行 node tools/stamp-injected-versions.mjs --update"
  );
});
