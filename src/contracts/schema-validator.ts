import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv, type ValidateFunction } from "ajv";
import { FactoryError } from "../errors/factory-error.js";

const require = createRequire(import.meta.url);
const addFormats = require("ajv-formats") as (ajv: Ajv) => void;
const SCHEMA_URL_PREFIX = "https://factory.local/schemas/";

/** The bundle ships with the package, so a command run from another project still finds its contracts. */
const PACKAGE_SCHEMAS = resolve(dirname(fileURLToPath(import.meta.url)), "../../schemas");

export class SchemaValidator {
  private constructor(private readonly ajv: Ajv) {}

  static async create(schemasDirectory?: string): Promise<SchemaValidator> {
    const directory = schemasDirectory
      ?? (existsSync(PACKAGE_SCHEMAS) ? PACKAGE_SCHEMAS : resolve(process.cwd(), "schemas"));
    const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
    addFormats(ajv);
    let files: string[];
    try {
      files = (await readdir(directory)).filter((file) => file.endsWith(".schema.json")).sort();
    } catch (error) {
      throw new FactoryError({
        code: "schemas_not_found",
        message: `Unable to read the contract schemas from ${directory}`,
        cause: error,
      });
    }
    for (const file of files) {
      const source = await readFile(resolve(directory, file), "utf8");
      const schema = JSON.parse(source) as Record<string, unknown>;
      ajv.addSchema(schema, `${SCHEMA_URL_PREFIX}${file}`);
    }
    return new SchemaValidator(ajv);
  }

  validate<T>(schemaFile: string, value: unknown): T {
    const schemaId = `${SCHEMA_URL_PREFIX}${schemaFile}`;
    const validate = this.ajv.getSchema(schemaId) as ValidateFunction | undefined;
    if (!validate) {
      throw new FactoryError({
        code: "schema_not_registered",
        message: `Schema is not registered: ${schemaFile}`,
      });
    }
    if (!validate(value)) {
      throw new FactoryError({
        code: "contract_validation_failed",
        message: `Value does not satisfy ${schemaFile}`,
        details: { schema: schemaFile, errors: validate.errors ?? [] },
      });
    }
    return value as T;
  }
}
