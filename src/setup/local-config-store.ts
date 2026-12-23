import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertNoSecrets } from "../config/load.js";
import type { LocalConfig } from "../contracts/generated/local-config.js";
import { SchemaValidator } from "../contracts/schema-validator.js";
import { FactoryError } from "../errors/factory-error.js";

export async function readLocalConfigOptional(projectRoot: string): Promise<LocalConfig | undefined> {
  try {
    const raw = JSON.parse(await readFile(resolve(projectRoot, ".factory/local.json"), "utf8")) as LocalConfig;
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new FactoryError({
      code: "config_read_failed",
      message: "Unable to parse .factory/local.json",
      cause: error,
    });
  }
}

/** Writes `.factory/local.json` atomically with 0600 permissions and secret/schema validation. */
export async function writeLocalConfig(projectRoot: string, local: LocalConfig): Promise<string> {
  assertNoSecrets(local, "$.local");
  const validator = await SchemaValidator.create();
  validator.validate<LocalConfig>("local-config.schema.json", local);
  const directory = resolve(projectRoot, ".factory");
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, "local.json");
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  await chmod(path, 0o600);
  return path;
}
