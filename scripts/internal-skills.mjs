import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = process.cwd();
const checkOnly = process.argv.includes("--check");

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const fields = {};
  if (match) {
    for (const line of match[1].split("\n")) {
      const separator = line.indexOf(":");
      if (separator > 0) fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
    }
  }
  return fields;
}

const skills = [];
for (const entry of readdirSync(resolve(root, "skills"), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!entry.isDirectory() || !entry.name.startsWith("factory-")) continue;
  const path = `skills/${entry.name}/SKILL.md`;
  const file = resolve(root, path);
  if (!existsSync(file)) throw new Error(`Missing ${path}`);
  const text = readFileSync(file, "utf8");
  const fields = frontmatter(text);
  if (fields.name !== entry.name || !fields.version || !fields.description) {
    throw new Error(`${path} needs matching name, version and description frontmatter`);
  }
  skills.push({
    id: entry.name,
    path,
    version: fields.version,
    role: fields.name.replace(/^factory-/, "").replace(/-/g, "_"),
    sha256: createHash("sha256").update(text).digest("hex"),
  });
}

const lock = `${JSON.stringify(skills, null, 2)}\n`;
const lockPath = resolve(root, "skills/internal.lock.json");
if (checkOnly) {
  if (readFileSync(lockPath, "utf8") !== lock) {
    console.error("Outdated internal skill lock: run node scripts/internal-skills.mjs");
    process.exitCode = 1;
  } else {
    console.log(`Internal skill lock is current (${skills.length} skills)`);
  }
} else {
  writeFileSync(lockPath, lock);
  console.log(`Wrote ${join("skills", "internal.lock.json")} (${skills.length} skills)`);
}
