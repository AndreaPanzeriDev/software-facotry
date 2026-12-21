import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { Ajv, type ValidateFunction } from "ajv";
import { FactoryError } from "../errors/factory-error.js";

const require = createRequire(import.meta.url);
const addFormats = require("ajv-formats") as (ajv: Ajv) => void;
const SCHEMA_URL_PREFIX = "https://factory.local/schemas/";

export class SchemaValidator {
  private constructor(private readonly ajv: Ajv) {}

  static async create(schemasDirectory = resolve(process.cwd(), "schemas")): Promise<SchemaValidator> {
    const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
    addFormats(ajv);
    const files = (await readdir(schemasDirectory))
      .filter((file) => file.endsWith(".schema.json"))
      .sort();
    for (const file of files) {
      const source = await readFile(resolve(schemasDirectory, file), "utf8");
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
