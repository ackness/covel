// Mechanical validation for project skills under .claude/skills/:
// SKILL.md frontmatter (name === dir, non-empty description), openai.yaml
// interface metadata, and live relative Markdown links.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const skillsRoot = path.join(root, ".claude/skills");

function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return null;
  return parseYaml(match[1]);
}

function validateSkillDirectory(skillDir) {
  const dirName = path.basename(skillDir);
  const problems = [];
  const skillMd = path.join(skillDir, "SKILL.md");
  if (!existsSync(skillMd)) {
    problems.push(`${dirName}: missing SKILL.md`);
    return problems;
  }

  const fm = parseFrontmatter(readFileSync(skillMd, "utf8"));
  if (!fm || typeof fm !== "object") {
    problems.push(`${dirName}/SKILL.md: missing YAML frontmatter`);
  } else {
    if (fm.name !== dirName) {
      problems.push(
        `${dirName}/SKILL.md: frontmatter name (${JSON.stringify(fm.name)}) must match directory name "${dirName}"`,
      );
    }
    if (typeof fm.description !== "string" || !fm.description.trim()) {
      problems.push(
        `${dirName}/SKILL.md: frontmatter description must be non-empty`,
      );
    }
  }

  const openaiYaml = path.join(skillDir, "agents/openai.yaml");
  if (!existsSync(openaiYaml)) {
    problems.push(`${dirName}: missing agents/openai.yaml`);
  } else {
    const parsed = parseYaml(readFileSync(openaiYaml, "utf8"));
    const iface = parsed?.interface;
    for (const key of ["display_name", "short_description", "default_prompt"]) {
      if (typeof iface?.[key] !== "string" || !iface[key].trim()) {
        problems.push(
          `${dirName}/agents/openai.yaml: missing interface.${key}`,
        );
      }
    }
  }

  const mdFiles = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".md")) mdFiles.push(full);
    }
  };
  walk(skillDir);

  for (const file of mdFiles) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const clean = line.replace(/`[^`]*`/g, "");
      for (const match of clean.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const href = match[1].trim().split(/\s+/)[0];
        if (!href || href.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(href)) {
          continue;
        }
        const target = href.split("#")[0];
        if (!target) continue;
        const resolved = path.resolve(path.dirname(file), target);
        if (!existsSync(resolved)) {
          problems.push(`${rel}:${i + 1}: broken relative link "${href}"`);
        }
      }
    }
  }

  return problems;
}

test("frontmatter parser validates matching name and description", () => {
  assert.deepEqual(
    parseFrontmatter("---\nname: demo\ndescription: Run demo.\n---\nBody"),
    { name: "demo", description: "Run demo." },
  );
  assert.equal(parseFrontmatter("# No frontmatter"), null);
});

test("every installed project skill satisfies frontmatter, metadata, and link contracts", () => {
  assert.ok(
    existsSync(skillsRoot),
    "expected .claude/skills directory to exist",
  );
  const problems = [];
  let checked = 0;
  for (const entry of readdirSync(skillsRoot).sort()) {
    const full = path.join(skillsRoot, entry);
    if (!statSync(full).isDirectory()) continue;
    checked += 1;
    problems.push(...validateSkillDirectory(full));
  }
  assert.ok(checked > 0, "expected at least one installed project skill");
  assert.deepEqual(problems, []);
});
