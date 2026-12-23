import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import { ProjectAgentRunner, StubProvider } from "../src/agents/index.js";
import { IntakeService } from "../src/intake/intake-service.js";
import { WorkRepository } from "../src/persistence/work.js";
import { createDatabaseHarness, baseSha } from "./helpers/database.js";

function services(harness: Awaited<ReturnType<typeof createDatabaseHarness>>) {
  const work = new WorkRepository(harness.database);
  const runner = new ProjectAgentRunner(harness.database, "project-1");
  return { work, intake: new IntakeService(work, runner) };
}

const readyResult = {
  outcome: "ready_for_approval",
  title: "Add CSV export",
  body: "Users need to export orders as CSV.",
  acceptance_criteria: ["The orders page offers a CSV download", "The file contains one row per order"],
  open_questions: [],
  kind: "feature",
  complexity: "medium",
};

describe("IntakeService", () => {
  it("stores a draft without creating any GitHub issue", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { work, intake } = services(harness);
      const github = new StubGitHubProvider();
      const { workItem, result } = await intake.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "I would like to export orders",
        provider: new StubProvider({ scenarios: { intake: { result: readyResult } } }),
      });
      expect(result.outcome).toBe("ready_for_approval");
      expect(workItem.githubIssueNumber).toBeNull();
      expect(workItem.title).toBe("Add CSV export");
      expect(workItem.acceptanceCriteria).toHaveLength(2);
      expect(workItem.readyAuthorizedAt).toBeNull();
      expect(github.calls).toHaveLength(0);
      expect(harness.database.prepare("SELECT role, status FROM project_attempts").get()).toMatchObject({ role: "intake", status: "succeeded" });
      expect(work.getWorkItem(workItem.id).kind).toBe("feature");
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps the request open when a decision is missing", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { intake } = services(harness);
      const { result } = await intake.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "make it faster",
        provider: new StubProvider({
          scenarios: { intake: { result: { outcome: "needs_input", title: "", body: "", acceptance_criteria: [], open_questions: ["Which page is slow?"] } } },
        }),
      });
      expect(result.outcome).toBe("needs_input");
      expect(result.open_questions).toEqual(["Which page is slow?"]);
    } finally {
      await harness.cleanup();
    }
  });

  it("concludes a conversation without an issue", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { intake } = services(harness);
      const { result } = await intake.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "how does the export work?",
        provider: new StubProvider({
          scenarios: { intake: { result: { outcome: "no_issue_needed", title: "", body: "", acceptance_criteria: [], open_questions: [] } } },
        }),
      });
      expect(result.outcome).toBe("no_issue_needed");
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects a role result that does not satisfy the intake contract", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { intake } = services(harness);
      await expect(intake.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "export orders",
        provider: new StubProvider({ scenarios: { intake: { result: { outcome: "ready_for_approval", title: "x", body: "y", acceptance_criteria: [], open_questions: [] } } } }),
      })).rejects.toMatchObject({ code: "contract_validation_failed" });
    } finally {
      await harness.cleanup();
    }
  });

  it("requires a structured role result", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { intake } = services(harness);
      await expect(intake.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "export orders",
        provider: new StubProvider(),
      })).rejects.toMatchObject({ code: "role_result_missing" });
    } finally {
      await harness.cleanup();
    }
  });

  it("creates the issue only after approval, into the holding column, and only once", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { work, intake } = services(harness);
      const github = new StubGitHubProvider();
      const { workItem } = await intake.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "export orders",
        provider: new StubProvider({ scenarios: { intake: { result: readyResult } } }),
      });
      const published = await intake.approveDraft({ workItemId: workItem.id, github });
      expect(published.githubIssueNumber).toBe(1);
      expect(published.readyAuthorizedAt).toBeNull();
      const issue = await github.getIssue(1);
      expect(issue.body).toContain("- [ ] The orders page offers a CSV download");
      expect(await github.getProjectItems(1)).toEqual([{ issueNumber: 1, status: "Backlog" }]);

      const again = await intake.approveDraft({ workItemId: workItem.id, github });
      expect(again.githubIssueNumber).toBe(1);
      expect(github.calls.filter((call) => call.method === "createIssue")).toHaveLength(1);
      expect(work.getWorkItem(workItem.id).githubIssueNumber).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("refuses to publish a draft without acceptance criteria", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { work, intake } = services(harness);
      const draft = work.createDraftWorkItem({ id: "draft-1", projectId: "project-1", title: "Draft", body: "Body", acceptanceCriteria: [] });
      await expect(intake.approveDraft({ workItemId: draft.id, github: new StubGitHubProvider() }))
        .rejects.toMatchObject({ code: "draft_not_ready" });
    } finally {
      await harness.cleanup();
    }
  });
});
