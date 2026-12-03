import fs from "node:fs";
import { config, root } from "./config.js";
import { streamChat } from "./ollama.js";
import { readExternalSkills } from "./skillsExternal.js";

export interface Skill {
  name: string;
  description: string;
  body: string;
  file: string;
}

const skillsDir = (): string => `${root}/prompts/skills`;

function parseSkillFile(file: string, raw: string): Skill {
  const lines = raw.split(/\r?\n/);
  let name = "";
  let description = "";
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (!name && line.startsWith("# ")) name = line.slice(2).trim();
    else if (!description && /^description:/i.test(line)) {
      description = line.replace(/^description:\s*/i, "").trim();
      bodyStart = i + 1;
    } else break;
    if (name && description) {
      bodyStart = i + 1;
      break;
    }
  }
  if (!name) name = file.split(/[\\/]/).pop()?.replace(/\.md$/, "") ?? "skill";
  const body = lines.slice(bodyStart).join("\n").trim();
  return { name, description: description || "No description.", body: body || raw, file };
}

export function listSkills(): Skill[] {
  const owned: Skill[] = [];
  try {
    owned.push(...fs
      .readdirSync(skillsDir())
      .filter((f) => f.endsWith(".md"))
      .map((f) => parseSkillFile(`${skillsDir()}/${f}`, fs.readFileSync(`${skillsDir()}/${f}`, "utf8"))));
  } catch {
    /* no local skills yet */
  }
  // Skills installed with the standard `npx skills` CLI are reference-only.
  const imported: Skill[] = readExternalSkills().map((skill) => ({ ...skill, file: `installed skill: ${skill.name}` }));
  // A local skill with the same name wins: the owner's copy is authoritative.
  const seen = new Set(owned.map((skill) => skill.name.toLowerCase()));
  return [...owned, ...imported.filter((skill) => !seen.has(skill.name.toLowerCase()))]
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function getSkill(name: string): Skill | null {
  const target = name.toLowerCase().trim();
  return (
    listSkills().find(
      (s) => s.name.toLowerCase() === target || s.file.toLowerCase().includes(target),
    ) ?? null
  );
}

export function skillsPromptBlock(): string {
  const skills = listSkills();
  if (skills.length === 0) return "";
  return [
    "## Skills you can use",
    "When the owner says \u201cuse skill <name>\u201d, its instructions are injected for that exchange — follow them.",
    ...skills.map((s) => `- ${s.name}: ${s.description}`),
  ].join("\n");
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "skill"
  );
}

/** Save a skill file. Returns the file path. */
export function saveSkill(name: string, description: string, body: string): string {
  fs.mkdirSync(skillsDir(), { recursive: true });
  const file = `${skillsDir()}/${slugify(name)}.md`;
  fs.writeFileSync(file, `# ${name.trim()}\ndescription: ${description.trim()}\n\n${body.trim()}\n`, "utf8");
  return file;
}

/**
 * Self skill creation: Priya drafts a reusable skill method for what the owner
 * described. Structured output keeps the file format valid.
 */
export async function draftSkill(name: string, want: string): Promise<Skill> {
  let raw = "";
  await streamChat(
    [
      {
        role: "system",
        content:
          "You design reusable skills for Priya (a personal AI companion). Given a name and what the owner wants, write the skill: description = one line saying when to use it; body = step-by-step method instructions Priya should follow whenever this skill is used (max ~15 lines, concrete, no fluff). Output only the JSON object.",
      },
      { role: "user" as const, content: `Skill name: ${name}\nWhat the owner wants: ${want}` },
    ],
    { onDelta: (t) => (raw += t) },
    {
      format: {
        type: "object",
        properties: { description: { type: "string" }, body: { type: "string" } },
        required: ["description", "body"],
      },
      think: false,
    },
  );
  let description = "";
  let body = "";
  try {
    const parsed = JSON.parse(raw) as { description?: string; body?: string };
    description = String(parsed.description ?? "").trim().slice(0, 200);
    body = String(parsed.body ?? "").trim().slice(0, 3000);
  } catch {
    /* fall through to defaults */
  }
  if (!body) body = `When using this skill: ${want}. Keep it short and concrete.`;
  if (!description) description = `Owner-taught skill: ${want}`.slice(0, 200);
  const file = saveSkill(name, description, body);
  return { name: name.trim(), description, body, file };
}
