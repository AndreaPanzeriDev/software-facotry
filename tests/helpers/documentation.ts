import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TaskEnvelope } from "../../src/contracts/generated/task-envelope.js";
import type { DocumentationPaths } from "../../src/documentation/index.js";
import { attempt } from "./providers.js";

export const PATHS: DocumentationPaths = {
  user: "docs/user",
  technical: "docs/technical",
  assets: "docs/assets",
  featureMap: ".factory/feature-map.json",
};

export const FEATURE = "orders-export";

export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

export type DocRoleBehaviour = (task: TaskEnvelope) => ReturnType<typeof attempt> | Promise<ReturnType<typeof attempt>>;

export function userBehaviour(overrides: { write?: boolean; screenshot?: "valid" | "invalid" | "none" } = {}): DocRoleBehaviour {
  return async (task) => {
    if (overrides.write !== false) {
      await mkdir(resolve(task.workspace_path, PATHS.user), { recursive: true });
      await writeFile(resolve(task.workspace_path, PATHS.user, `${FEATURE}.md`), "# Export\n");
    }
    const screenshots = [];
    if (overrides.screenshot !== "none") {
      await mkdir(resolve(task.workspace_path, PATHS.assets), { recursive: true });
      await writeFile(resolve(task.workspace_path, PATHS.assets, `${FEATURE}.png`), overrides.screenshot === "invalid" ? "not an image" : PNG);
      screenshots.push({ feature_id: FEATURE, path: `${PATHS.assets}/${FEATURE}.png`, description: "Export button" });
    }
    return attempt(task, {
      result: {
        documents: [{ feature_id: FEATURE, path: `${PATHS.user}/${FEATURE}.md`, action: overrides.write === false ? "unchanged" : "created", summary: "Described the export flow" }],
        screenshots,
        observed: [{ feature_id: FEATURE, description: "the export button downloads a CSV", verified: true }],
        unverified: [],
        proposed_features: [],
      },
    });
  };
}

export function technicalBehaviour(feature: string = FEATURE, writes = true): DocRoleBehaviour {
  return async (task) => {
    if (writes) {
      await mkdir(resolve(task.workspace_path, PATHS.technical), { recursive: true });
      await writeFile(resolve(task.workspace_path, PATHS.technical, `${feature}.md`), "# Implementation\n");
      await mkdir(resolve(task.workspace_path, ".factory"), { recursive: true });
      await writeFile(
        resolve(task.workspace_path, PATHS.featureMap),
        JSON.stringify({ version: 1, features: [{ id: feature, title: "Orders export", user_doc: `${PATHS.user}/${feature}.md`, technical_doc: `${PATHS.technical}/${feature}.md` }] }, null, 2),
      );
    }
    return attempt(task, {
      result: {
        documents: [{ feature_id: feature, path: `${PATHS.technical}/${feature}.md`, action: writes ? "created" : "unchanged", summary: "Mapped the export implementation" }],
        mappings: [{ feature_id: feature, components: ["OrdersPage"], apis: ["GET /orders/export"], data: ["orders"], tests: ["orders-export.test.ts"], sources: ["src/orders/export.ts:12"] }],
        discrepancies: [],
        unverified: [],
      },
    });
  };
}

export const approvedReview: DocRoleBehaviour = (task) => attempt(task, {
  result: { documents_reviewed: [`${PATHS.user}/${FEATURE}.md`, `${PATHS.technical}/${FEATURE}.md`], findings: [], verdict: "approved" },
});
