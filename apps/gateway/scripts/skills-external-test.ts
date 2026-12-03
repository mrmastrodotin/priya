// Verifies Priya can read skills installed under .zcode/skills and .agents/skills,
// and that a local skill shadows an installed one of the same name.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { root } from "../src/config.js";
import { readExternalSkills } from "../src/skillsExternal.js";
import { listSkills, saveSkill } from "../src/skills.js";

const installed = readExternalSkills();
assert.ok(installed.length >= 1, "at least one installed skill is readable");
for (const skill of installed) {
  assert.ok(skill.name.length > 0, "skill has a name");
  assert.ok(skill.description.length > 0, `${skill.name} has a description`);
  assert.ok(skill.body.length > 0, `${skill.name} has a body`);
  assert.ok(!skill.body.startsWith("--") , `${skill.name} body excludes the frontmatter fence`);
}

const sample = installed.find((skill) => skill.name === "find-skills") ?? installed[0];
assert.ok(!sample.body.includes("description:"), "frontmatter is stripped from the body");

const listed = listSkills();
assert.ok(listed.some((skill) => skill.name === sample.name), "listSkills surfaces installed skills");

// A local skill must win over an installed skill with the same name.
const shadow = path.join(root, "prompts", "skills", `${sample.name}.md`);
const existed = fs.existsSync(shadow);
if (!existed) {
  saveSkill(sample.name, "LOCAL SHADOW FIXTURE", "Local body wins.");
  try {
    const shadowed = listSkills().filter((skill) => skill.name.toLowerCase() === sample.name.toLowerCase());
    assert.equal(shadowed.length, 1, "the installed copy is not duplicated");
    assert.match(shadowed[0].description, /LOCAL SHADOW FIXTURE/);
  } finally {
    fs.rmSync(shadow, { force: true });
  }
}
console.log(`PASS external skills: ${installed.length} installed skill(s) read; frontmatter stripped; local shadows installed`);
