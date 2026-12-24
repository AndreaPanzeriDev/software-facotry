import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { AgentProvider } from "../agents/provider.js";
import { ProjectAgentRunner } from "../agents/runner.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { UiResult } from "../contracts/generated/ui-result.js";
import { FactoryError } from "../errors/factory-error.js";
import type { FactoryDatabase } from "../persistence/database.js";
import { SkillRegistry } from "../skills/registry.js";
import { composeRolePrompt } from "../tasks/prompt.js";
import { assertDashboard, validateDashboard, type DashboardReport } from "./guard.js";

export interface GenerateDashboardInput {
  database: FactoryDatabase;
  projectId: string;
  projectRoot: string;
  headSha: string;
  project: TaskEnvelope["project"];
  provider: AgentProvider;
  theme: string;
  title?: string;
  /** Repository-relative folder of the personal dashboard. */
  rootRelative?: string;
  model?: string;
}

export interface GenerateDashboardResult {
  root: string;
  dashboard: DashboardReport;
  result: UiResult;
}

/**
 * Runs the `/factory-ui` role to create or refine the optional personal dashboard,
 * then enforces the dashboard guard: no network, no inline handlers, only Core API calls.
 */
export async function generateDashboard(input: GenerateDashboardInput): Promise<GenerateDashboardResult> {
  const rootRelative = input.rootRelative ?? ".factory/ui";
  const absoluteRoot = resolve(input.projectRoot, rootRelative);
  const attemptId = `attempt-ui-${randomUUID()}`;
  const registry = SkillRegistry.load();
  const prompt = composeRolePrompt({
    title: "Factory ui task",
    internal: { id: "factory-ui", version: registry.get("factory-ui").version, prompt: registry.prompt("factory-ui") },
    vendored: [],
    constraints: [
      `Write only inside ${rootRelative}/.`,
      "No inline event handlers, no eval/new Function, no external URLs.",
      "Only call the documented Core API endpoints; ask the human actor id before approve-local.",
      "Include <factory-questions-panel></factory-questions-panel> in the main layout for the Core questions inbox (do not re-implement its form logic).",
    ],
    outputContract: [
      "Return exactly one JSON object, without markdown or commentary.",
      "result must contain files (one entry per file you wrote), endpoints_used, actions_exposed, theme and unverified.",
    ].join("\n"),
    context: [
      `Project root: ${input.projectRoot}`,
      `Dashboard directory: ${rootRelative}/ (absolute: ${absoluteRoot})`,
      `Requested theme: ${input.theme}`,
      ...(input.title ? [`Dashboard title: ${input.title}`] : []),
      "Core API base URL is the page origin; endpoints: GET /api/health, GET /api/projects, GET /api/runs, GET /api/runs/{id}, GET /api/stats, GET /api/questions, POST /api/runs/{id}/actions/approve-local, POST /api/runs/{id}/actions/answer, POST /api/runs/{id}/actions/pause, POST /api/runs/{id}/actions/resume.",
      "The Core serves a guaranteed <factory-questions-panel> custom element at /ui/core/questions.js and injects it automatically if omitted; placing the tag inside your layout puts the questions inbox exactly where you design it.",
    ],
    resultSchemaFile: "ui-result.schema.json",
  });
  const task: TaskEnvelope = {
    schema_version: 1,
    task_id: `task-ui-${randomUUID()}`,
    run_id: `project:${input.projectId}`,
    attempt_id: attemptId,
    role: "ui",
    project: input.project,
    work_item: {
      id: `ui-${input.theme}`,
      github_issue_number: null,
      title: `Dashboard (${input.theme})`,
      body: `Create or refine the personal dashboard in ${rootRelative} with theme ${input.theme}.`,
      acceptance_criteria: ["The dashboard passes the factory ui guard", "The theme changes presentation only"],
    },
    base_sha: input.headSha,
    workspace_path: input.projectRoot,
    allowed_tools: ["read", "write"],
    context_policy: {
      allow_source: false,
      allow_diff: false,
      allow_builder_summary: false,
      allow_external_docs: false,
      allowed_paths: [rootRelative],
    },
    constraints: { instructions: ["Never write outside the dashboard directory.", "Never load external resources."] },
    inputs: { root: rootRelative, theme: input.theme, title: input.title ?? "Software Factory" },
    budget: { max_seconds: 600 },
    prompt: prompt.prompt,
  };
  const runner = new ProjectAgentRunner(input.database, input.projectId, { roleResultSchemas: { ui: "ui-result.schema.json" } });
  const attempt = await runner.execute({
    provider: input.provider,
    task,
    ...(input.model ? { model: input.model } : {}),
    skillVersions: registry.versions(),
  });
  if (attempt.status !== "completed") {
    throw new FactoryError({ code: "ui_not_completed", message: `UI generation ended with status ${attempt.status}` });
  }
  const result = attempt.result as unknown as UiResult;
  const dashboard = await validateDashboard(absoluteRoot);
  assertDashboard(dashboard);
  return { root: absoluteRoot, dashboard, result };
}
