import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { SchemaValidator } from "../contracts/schema-validator.js";
import type { FeatureMap } from "../contracts/generated/feature-map.js";

export interface DocumentationStatus {
  userDocuments: number;
  technicalDocuments: number;
  screenshots: number;
  featureMap: "missing" | "valid" | "invalid";
  features: number;
}

async function count(directory: string, matches: (file: string) => boolean): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) total += await count(resolve(directory, entry.name), matches);
    else if (matches(entry.name)) total += 1;
  }
  return total;
}

/** Read-only report of the documentation present in a project directory. */
export async function inspectDocumentation(
  projectRoot: string,
  paths: { user: string; technical: string; assets: string; featureMap: string },
  validator?: SchemaValidator,
): Promise<DocumentationStatus> {
  const userDocuments = await count(resolve(projectRoot, paths.user), (file) => file.endsWith(".md"));
  const technicalDocuments = await count(resolve(projectRoot, paths.technical), (file) => file.endsWith(".md"));
  const screenshots = await count(resolve(projectRoot, paths.assets), (file) => /\.(png|jpe?g|webp)$/i.test(file));

  let featureMap: DocumentationStatus["featureMap"] = "missing";
  let features = 0;
  try {
    const content = await readFile(resolve(projectRoot, paths.featureMap), "utf8");
    try {
      const schema = validator ?? await SchemaValidator.create();
      features = schema.validate<FeatureMap>("feature-map.schema.json", JSON.parse(content)).features.length;
      featureMap = "valid";
    } catch {
      featureMap = "invalid";
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { userDocuments, technicalDocuments, screenshots, featureMap, features };
}
