import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/index.js";
import {
  executeIntakeApprove,
  executeIntakeDraft,
  executePlanApprove,
  executePlanDraft,
  executePlanPublish,
  executeReady,
  executeResearch,
} from "../src/cli/pre-run-commands.js";
import { openCliContext, type CliContext, type CliRuntime } from "../src/cli/runtime.js";
import { WorkRepository } from "../src/persistence/work.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import { RoleProvider, attempt } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

async function prepared() {
  const workspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(workspace);
  await writeProjectConfiguration(repositoryPath, {
    id: "portal",
    name: "Portal",
    repository: "example-org/portal",
    githubProject: 1,
    verification: [{ command: "pnpm test" }],
  });
  await writeFile(resolve(repositoryPath, ".factory/local.json"), JSON.stringify({
    schema_version: 1,
    providers: { default_profile: "flash", profiles: { flash: { provider: "opencode", model: "stub-model" } } },
  }), "utf8");
  const runtime: CliRuntime = {
    cwd: repositoryPath,
    env: { FACTORY_HOME: workspace.factoryHome },
    stdout: () => undefined,
    stderr: () => undefined,
  };
  const context: CliContext = await openCliContext(runtime);
  const github = new StubGitHubProvider();
  const provider = new RoleProvider({
    intake: (task) => attempt(task, {
      result: {
        outcome: "ready_for_approval",
        title: "Add CSV export",
        body: "Users need a CSV download on the orders page.",
        acceptance_criteria: ["The orders page offers a CSV download"],
        open_questions: [],
        kind: "feature",
        complexity: "low",
        documentation_impact: "user",
      },
    }),
    plan: (task) => attempt(task, {
      result: {
        spec: { problem: "Export needed", solution: "Add export", out_of_scope: [], testing_decisions: ["unit"] },
        tickets: [
          { id: "api", title: "API export", what_to_build: "Add endpoint", acceptance_criteria: ["Endpoint returns CSV"], blocked_by: [] },
          { id: "ui", title: "UI button", what_to_build: "Add button", acceptance_criteria: ["Button downloads CSV"], blocked_by: ["api"] },
        ],
      },
    }),
    docs_research: (task) => attempt(task, {
      result: {
        status: "resolved",
        intent: "How to format CSV",
        sources: [{ url: "https://example.org/rfc4180", type: "official_docs", supports: ["CSV format"] }],
        guidance: [{ instruction: "Quote fields containing commas", source_urls: ["https://example.org/rfc4180"] }],
        unresolved: [],
      },
    }),
  });
  return {
    workspace,
    context,
    github,
    dependencies: { providerFactory: () => provider, github },
    release: async () => {
      context.database.close();
      await context.release();
      await workspace.cleanup();
    },
  };
}

describe("pre-run commands", () => {
  it("drafts and explicitly approves an intake issue, plans, researches and authorizes Ready", async () => {
    const fixture = await prepared();
    try {
      const draft = await executeIntakeDraft(fixture.context, { request: "Add CSV export to the orders page" }, fixture.dependencies);
      expect(draft).toMatchObject({
        outcome: "ready_for_approval",
        workItem: { id: expect.any(String), title: "Add CSV export", githubIssueNumber: null, readyAuthorizedAt: null },
      });
      const workItemId = draft.workItem.id;
      expect((await executeReady(fixture.context, { workItemId }, fixture.dependencies)).readyAuthorizedAt).not.toBeNull();

      const approved = await executeIntakeApprove(fixture.context, { workItemId }, fixture.dependencies);
      expect(approved.githubIssueNumber).toBe(1);
      expect(fixture.github.calls.some((call) => call.method === "createIssue")).toBe(true);
      expect(fixture.github.calls.some((call) => call.method === "setProjectStatus")).toBe(true);
      const issue = await fixture.github.getIssue(1);
      expect(issue.body).toContain("The orders page offers a CSV download");
      expect(await fixture.github.getProjectItems(1)).toEqual([{ issueNumber: 1, status: "Backlog" }]);

      // An explicit CLI authorization also moves the card to the Ready column.
      await executeReady(fixture.context, { workItemId }, fixture.dependencies);
      expect(await fixture.github.getProjectItems(1)).toEqual([{ issueNumber: 1, status: "Ready" }]);

      const plan = await executePlanDraft(fixture.context, { request: "Ship CSV export" }, fixture.dependencies);
      expect(plan).toMatchObject({ status: "draft", projectId: "portal" });
      expect((plan.tickets as Array<{ id: string }>).map((ticket) => ticket.id)).toEqual(["api", "ui"]);
      expect(executePlanApprove(fixture.context, plan.id).status).toBe("approved");

      const published = await executePlanPublish(fixture.context, { planId: plan.id }, fixture.dependencies);
      expect(published).toHaveLength(2);
      expect(published.map((ticket) => ticket.issueNumber)).toEqual([2, 3]);
      const work = new WorkRepository(fixture.context.database);
      for (const ticket of published) {
        expect(work.getWorkItem(ticket.workItemId).readyAuthorizedAt).toBeNull();
      }

      const research = await executeResearch(fixture.context, { question: "How should CSV fields be quoted?" }, fixture.dependencies);
      expect(research.status).toBe("resolved");
      const records = fixture.context.database.prepare("SELECT COUNT(*) AS count FROM research_records").get() as { count: number };
      expect(records.count).toBe(1);
    } finally {
      await fixture.release();
    }
  });

  it("refuses Ready authorization without an argument and for an unknown work item", async () => {
    const fixture = await prepared();
    try {
      await expect(executeReady(fixture.context, {})).rejects.toMatchObject({ code: "ready_argument_missing" });
      await expect(executeReady(fixture.context, { workItemId: "missing" }))
        .rejects.toMatchObject({ code: "work_item_not_found" });
    } finally {
      await fixture.release();
    }
  });
});
