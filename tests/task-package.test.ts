import { describe, expect, it } from "vitest";
import { WorkRepository } from "../src/persistence/work.js";
import { buildTaskPackage } from "../src/tasks/task-package.js";
import { createDatabaseHarness } from "./helpers/database.js";

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

function contextPolicy() {
  return {
    allow_source: true,
    allow_diff: true,
    allow_builder_summary: false,
    allow_external_docs: true,
    allowed_paths: ["."],
  };
}

describe("buildTaskPackage", () => {
  it("builds a normalized build task from a published work item", async () => {
    const harness = await createDatabaseHarness();
    try {
      const work = new WorkRepository(harness.database);
      const item = work.createDraftWorkItem({
        id: "w1",
        projectId: "project-1",
        title: "Add export",
        body: "Users need CSV export",
        acceptanceCriteria: ["CSV download exists"],
      });
      work.attachIssue({ id: item.id, issueNumber: 12 });
      const task = buildTaskPackage({
        run: harness.repository.getRun("run-1"),
        workItem: work.getWorkItem(item.id),
        taskId: "task-1",
        attemptId: "attempt-1",
        workspacePath: "/tmp/worktree",
        allowedTools: ["read", "write", "shell"],
        contextPolicy: contextPolicy(),
        project,
      });
      expect(task.role).toBe("build");
      expect(task.work_item.github_issue_number).toBe(12);
      expect(task.work_item.acceptance_criteria).toEqual(["CSV download exists"]);
      expect(task.base_sha).toBe(harness.repository.getRun("run-1").baseSha);
    } finally {
      await harness.cleanup();
    }
  });

  it("refuses a work item without an issue or acceptance criteria", async () => {
    const harness = await createDatabaseHarness();
    try {
      const work = new WorkRepository(harness.database);
      const draft = work.createDraftWorkItem({ id: "w2", projectId: "project-1", title: "T", body: "B", acceptanceCriteria: ["x"] });
      const run = harness.repository.getRun("run-1");
      expect(() => buildTaskPackage({
        run, workItem: draft, taskId: "t", attemptId: "a", workspacePath: "/tmp", allowedTools: ["read"], contextPolicy: contextPolicy(), project,
      })).toThrowError(expect.objectContaining({ code: "task_package_missing_issue" }));

      work.attachIssue({ id: draft.id, issueNumber: 3 });
      const empty = work.createDraftWorkItem({ id: "w3", projectId: "project-1", title: "T", body: "B", acceptanceCriteria: [] });
      work.attachIssue({ id: empty.id, issueNumber: 4 });
      expect(() => buildTaskPackage({
        run, workItem: work.getWorkItem(empty.id), taskId: "t", attemptId: "a", workspacePath: "/tmp", allowedTools: ["read"], contextPolicy: contextPolicy(), project,
      })).toThrowError(expect.objectContaining({ code: "task_package_missing_criteria" }));
    } finally {
      await harness.cleanup();
    }
  });
});
