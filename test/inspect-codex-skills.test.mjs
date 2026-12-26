import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoDuplicateSkillName,
  collectCachedSkills,
  findDuplicatesByName,
} from "../tools/inspect-codex-skills.mjs";

test("collectCachedSkills deduplicates same path across multiple cwd groups", () => {
  const skills = collectCachedSkills([
    { groups: [
      { cwd: "E:\\projA", skills: [{ name: "openspec", path: "C:\\Users\\LYNX\\.codex\\skills\\openspec\\SKILL.md" }] },
      { cwd: "E:\\projB", skills: [{ name: "openspec", path: "c:/users/lynx/.codex/skills/openspec/SKILL.md" }] },
    ] },
  ]);
  assert.equal(skills.length, 1);
  assert.deepEqual(findDuplicatesByName(skills), {});
  assertNoDuplicateSkillName(skills, "openspec");
});

test("findDuplicatesByName catches distinct project-local vs global skill paths", () => {
  const skills = collectCachedSkills([
    { groups: [
      { cwd: "E:\\projA", skills: [{ name: "openspec", path: "C:\\Users\\LYNX\\.codex\\skills\\openspec\\SKILL.md" }] },
      { cwd: "E:\\projB", skills: [{ name: "openspec", path: "E:\\projB\\.agents\\skills\\openspec\\SKILL.md" }] },
    ] },
  ]);
  assert.equal(Object.keys(findDuplicatesByName(skills)).length, 1);
  assert.throws(() => assertNoDuplicateSkillName(skills, "openspec"), /duplicate enabled skill "openspec"/);
});
