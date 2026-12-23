import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openCliContext } from "../src/cli/runtime.js";
import { executePrune } from "../src/cli/prune-command.js";
import { loadConfig } from "../src/cli/runtime.js";
import { GitRepository } from "../src/git/git-repository.js";
import { ProjectService } from "../src/projects/index.js";
import { WorkRepository } from "../src/persistence/work.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

describe("factory prune", () => {
  it("removes worktrees and scratch directories only for terminal runs", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      await writeProjectConfiguration(repositoryPath, {
        id: "portal",
        name: "Portal",
        repository: "example-org/portal",
        githubProject: 1,
        verification: [{ command: "pnpm test" }],
      });
      await writeFile(resolve(repositoryPath, ".factory/local.json"), JSON.stringify({ schema_version: 1 }), "utf8");
      const runtime = {
        cwd: repositoryPath,
        env: { FACTORY_HOME: workspace.factoryHome },
        stdout: () => undefined,
        stderr: () => undefined,
      };
      const context = await openCliContext(runtime);
      try {
        const loaded = await loadConfig(runtime);
        new ProjectService(context.database).register({
          id: loaded.config.project.id,
          name: loaded.config.project.name,
          repositoryOwner: loaded.config.project.repository.owner,
          repositoryName: loaded.config.project.repository.name,
          repositoryRemote: loaded.config.project.repository.remote,
          githubProjectOwner: loaded.config.project.github_project.owner,
          githubProjectNumber: loaded.config.project.github_project.number,
          config: loaded.config,
          configHash: loaded.configHash,
        });
        const git = new GitRepository({ repositoryPath });
        const failedWorktree = await git.createWorktree({
          worktreePath: git.worktreePathFor("run-failed"),
          branch: "factory/run-failed",
        });
        const activeWorktree = await git.createWorktree({
          worktreePath: git.worktreePathFor("run-active"),
          branch: "factory/run-active",
        });
        await mkdir(git.scratchPathFor("run-failed", "-qa"), { recursive: true });
        await mkdir(git.scratchPathFor("run-active", "-qa"), { recursive: true });
        const work = new WorkRepository(context.database);
        for (const id of ["work-failed", "work-active"]) {
          work.createDraftWorkItem({ id, projectId: "portal", title: "Work", body: "Body", acceptanceCriteria: ["It works"] });
        }
        for (const [id, workItemId, base] of [
          ["run-failed", "work-failed", failedWorktree.baseSha],
          ["run-active", "work-active", activeWorktree.baseSha],
        ] as const) {
          context.repository.createRun({
            id,
            workItemId,
            projectId: "portal",
            baseBranch: "master",
            testBranch: "test",
            baseSha: base,
            skillBundleVersion: "b",
            policyVersion: "p",
            configHash: "f".repeat(64),
          });
        }
        context.workflow.fail("run-failed", "test failure");

        await expect(executePrune(context, { runId: "run-active" })).rejects.toMatchObject({ code: "run_not_terminal" });

        const result = await executePrune(context);
        expect(result.removed).toContain(git.worktreePathFor("run-failed"));
        expect(result.removed).toContain(git.scratchPathFor("run-failed", "-qa"));
        expect(result.removed).not.toContain(git.worktreePathFor("run-active"));
        expect(existsSync(git.worktreePathFor("run-failed"))).toBe(false);
        expect(existsSync(git.worktreePathFor("run-active"))).toBe(true);
        expect(existsSync(git.scratchPathFor("run-active", "-qa"))).toBe(true);
      } finally {
        context.database.close();
        await context.release();
      }
    } finally {
      await workspace.cleanup();
    }
  });
});
