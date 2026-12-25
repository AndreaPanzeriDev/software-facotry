import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { compileFromFile } from "json-schema-to-typescript";

const schemaNames = [
  "task-envelope",
  "attempt-result",
  "evidence-ref",
  "finding",
  "approval",
  "operation-context",
  "project-config",
  "local-config",
  "intake-result",
  "analysis-result",
  "build-result",
  "qa-result",
  "security-result",
  "review-result",
  "user-doc-result",
  "technical-doc-result",
  "docs-review-result",
  "feature-map",
  "research-result",
  "plan-result",
  "preflight-result",
  "preview-existing-command",
  "preview-docker-compose",
  "preview-kubernetes",
  "preview-storybook",
  "ui-result",
];
const root = process.cwd();
const checkOnly = process.argv.includes("--check");
let outdated = false;

await mkdir(resolve(root, "src/contracts/generated"), { recursive: true });
for (const name of schemaNames) {
  const source = resolve(root, "schemas", `${name}.schema.json`);
  const destination = resolve(root, "src/contracts/generated", `${name}.ts`);
  const generated = await compileFromFile(source, {
    bannerComment: "/* Generated from JSON Schema. Do not edit directly. */",
    cwd: resolve(root, "schemas"),
    style: { singleQuote: true, semi: true },
  });
  if (checkOnly) {
    let current = "";
    try {
      current = await readFile(destination, "utf8");
    } catch {
      current = "";
    }
    if (current !== generated) {
      console.error(`Outdated generated types: ${destination}`);
      outdated = true;
    }
  } else {
    await writeFile(destination, generated, "utf8");
    console.log(`Generated ${destination}`);
  }
}

if (outdated) process.exitCode = 1;
