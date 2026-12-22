import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_SCHEMAS = resolve(dirname(fileURLToPath(import.meta.url)), "../../schemas");
const cache = new Map<string, unknown>();

function schemaDirectory(): string {
  return existsSync(PACKAGE_SCHEMAS) ? PACKAGE_SCHEMAS : resolve(process.cwd(), "schemas");
}

/** The raw JSON Schema of a contract, read once from the bundle. */
export function roleResultSchema(file: string): unknown {
  const cached = cache.get(file);
  if (cached !== undefined) return cached;
  const parsed = JSON.parse(readFileSync(resolve(schemaDirectory(), file), "utf8")) as unknown;
  cache.set(file, parsed);
  return parsed;
}

/**
 * Prompt lines that give an agent the exact contract of its `result` object.
 * An agent that is told only "follow the role contract" invents field names and enum
 * values, and the Core then rejects a result that is otherwise correct.
 */
export function resultSchemaContract(file: string): string[] {
  return [
    `Your \`result\` object must satisfy this JSON Schema exactly: every required field present, no field outside the schema, and every enum value written exactly as listed.`,
    JSON.stringify(roleResultSchema(file)),
  ];
}
