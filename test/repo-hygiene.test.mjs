import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("slash-host.ps1 keeps its UTF-8 BOM", () => {
  const file = path.join(root, "hosts", "slash", "slash-host.ps1");
  const head = fs.readFileSync(file).subarray(0, 3);
  assert.deepEqual([...head], [0xef, 0xbb, 0xbf]);
});

test("CLAUDE.md and GEMINI.md stay symlinks to AGENTS.md", () => {
  for (const name of ["CLAUDE.md", "GEMINI.md"]) {
    const target = path.join(root, name);
    assert.ok(fs.lstatSync(target).isSymbolicLink(), `${name} must be a symlink`);
    assert.equal(fs.readlinkSync(target), "AGENTS.md");
  }
});
