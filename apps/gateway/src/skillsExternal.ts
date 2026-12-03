import fs from "node:fs";
import path from "node:path";
import { root } from "./config.js";

export interface ExternalSkill { name: string; description: string; body: string }

/** Folder names accepted from the skills CLI install layout. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FRONTMATTER_FENCE = "-".repeat(3);

/** Parse the small YAML frontmatter block (name, description) without a YAML dependency. */
function parseFrontmatter(text: string): { name: string; description: string; body: string } | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== FRONTMATTER_FENCE) return null;
  let close = -1;
  for (let index = 1; index < lines.length; index++) {
    if (lines[index].trim() === FRONTMATTER_FENCE) { close = index; break; }
  }
  if (close < 0) return null;
  let name = "";
  let description = "";
  for (const line of lines.slice(1, close)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key !== "name" && key !== "description") continue;
    let value = line.slice(colon + 1).trim();
    if (value.length > 1) {
      const first = value[0];
      if ((first === '"' || first === "'") && value.endsWith(first)) value = value.slice(1, -1);
    }
    if (key === "name") name = value;
    else description = value;
  }
  const body = lines.slice(close + 1).join("\n").trim();
  if (!body) return null;
  return { name, description, body };
}

/** Every place the skills CLI or ZCode installs a SKILL.md tree. */
const SKILL_ROOTS = [
  path.join(root, ".agents", "skills"),
  path.join(root, ".zcode", "skills"),
];

/**
 * Read skills installed by the standard `npx skills` CLI (`.agents/skills`) or
 * by ZCode (`.zcode/skills`). Everything here is untrusted third-party text
 * used as reference only: it grants no tools and no approvals.
 */
export function readExternalSkills(): ExternalSkill[] {
  const skills: ExternalSkill[] = [];
  for (const base of SKILL_ROOTS) {
    let names: string[];
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!SAFE_NAME.test(name)) continue;
      if (path.basename(name) !== name) continue;
      const directory = path.join(base, name);
      const file = path.join(directory, "SKILL.md");
      let text: string;
      try {
        if (!fs.lstatSync(directory).isDirectory()) continue;
        if (!fs.lstatSync(file).isFile()) continue;
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const parsed = parseFrontmatter(text);
      if (!parsed) continue;
      skills.push({
        name: (parsed.name || name).slice(0, 120),
        description: (parsed.description || "Imported skill.").slice(0, 500),
        body: parsed.body.slice(0, 20_000),
      });
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}
