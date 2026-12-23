import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { GitRepository } from "../src/git/git-repository.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

describe("GitRepository", () => {
  it("creates an isolated worktree from master, commits, inspects and pushes a feature", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      const repository = new GitRepository({ repositoryPath });
      const { stdout: masterHead } = await execFileAsync("git", ["-C", repositoryPath, "rev-parse", "master"]);
      const worktree = await repository.createWorktree({
        worktreePath: resolve(repositoryPath, ".factory/worktrees/run-1"),
        branch: "factory/run-1",
      });
      expect(worktree.baseSha).toBe(masterHead.trim());
      await writeFile(resolve(worktree.path, "feature.txt"), "feature\n");
      const head = await repository.commit({ worktreePath: worktree.path, paths: ["feature.txt"], message: "Add feature" });
      const diff = await repository.inspectDiff(worktree.path);
      expect(diff.headSha).toBe(head);
      expect(diff.files).toEqual([{ path: "feature.txt", status: "A", additions: 1, deletions: 0 }]);
      await repository.push({ worktreePath: worktree.path });
      const { stdout: remoteHead } = await execFileAsync("git", ["--git-dir", `${workspace.root}/remote.git`, "rev-parse", "refs/heads/factory/run-1"]);
      expect(remoteHead.trim()).toBe(head);
      const { stdout: mainBranch } = await execFileAsync("git", ["-C", repositoryPath, "branch", "--show-current"]);
      expect(mainBranch.trim()).toBe("master");
    } finally {
      await workspace.cleanup();
    }
  });

  it("rejects direct pushes from a protected branch", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      const repository = new GitRepository({ repositoryPath });
      await expect(repository.push({ worktreePath: repositoryPath })).rejects.toMatchObject({ code: "protected_branch_write" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("rejects secret-bearing paths and worktrees outside the configured root", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      const repository = new GitRepository({ repositoryPath });
      await expect(repository.createWorktree({ worktreePath: resolve(workspace.root, "outside"), branch: "factory/run-1" }))
        .rejects.toMatchObject({ code: "invalid_worktree_path" });
      const worktree = await repository.createWorktree({
        worktreePath: resolve(repositoryPath, ".factory/worktrees/run-1"),
        branch: "factory/run-1",
      });
      await writeFile(resolve(worktree.path, ".env.local"), "TOKEN=secret\n");
      await expect(repository.commit({ worktreePath: worktree.path, paths: [".env.local"], message: "Secret" }))
        .rejects.toMatchObject({ code: "secret_path_forbidden" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("merges a feature into test without changing master", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);
      const repository = new GitRepository({ repositoryPath });
      const worktree = await repository.createWorktree({
        worktreePath: resolve(repositoryPath, ".factory/worktrees/run-1"),
        branch: "factory/run-1",
      });
      await writeFile(resolve(worktree.path, "feature.txt"), "feature\n");
      const featureHead = await repository.commit({ worktreePath: worktree.path, paths: ["feature.txt"], message: "Add feature" });
      await repository.push({ worktreePath: worktree.path });
      const mergeSha = await repository.mergeFeatureIntoTest({
        featureWorktreePath: worktree.path,
        expectedHeadSha: featureHead,
      });
      expect(mergeSha).toMatch(/^[a-f0-9]{40}$/);
      expect(await repository.verifyAncestry(mergeSha, "origin/test")).toBe(true);
      expect(await repository.verifyAncestry(mergeSha, "master")).toBe(false);
    } finally {
      await workspace.cleanup();
    }
  });

  it("rejects test integration when the feature HEAD changed", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);
      const repository = new GitRepository({ repositoryPath });
      const worktree = await repository.createWorktree({
        worktreePath: resolve(repositoryPath, ".factory/worktrees/run-1"),
        branch: "factory/run-1",
      });
      await expect(repository.mergeFeatureIntoTest({
        featureWorktreePath: worktree.path,
        expectedHeadSha: "a".repeat(40),
      })).rejects.toMatchObject({ code: "head_mismatch" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("fetches a branch pushed from another clone and reports whether a commit exists", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repositoryPath = await createTestRepository(workspace);
      await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);
      await execFileAsync("git", ["-C", repositoryPath, "push", "--quiet", "origin", "test"]);
      const repository = new GitRepository({ repositoryPath });

      const other = await mkdtemp(join(workspace.root, "other-clone-"));
      await execFileAsync("git", ["clone", "--quiet", resolve(workspace.root, "remote.git"), other]);
      await execFileAsync("git", ["-C", other, "config", "user.name", "GitHub"]);
      await execFileAsync("git", ["-C", other, "config", "user.email", "github@example.invalid"]);
      await execFileAsync("git", ["-C", other, "checkout", "--quiet", "-B", "test", "origin/test"]);
      await writeFile(resolve(other, "remote.txt"), "remote\n");
      await execFileAsync("git", ["-C", other, "add", "remote.txt"]);
      await execFileAsync("git", ["-C", other, "commit", "-q", "-m", "Remote change"]);
      const remoteSha = (await execFileAsync("git", ["-C", other, "rev-parse", "HEAD"])).stdout.trim();
      await execFileAsync("git", ["-C", other, "push", "--quiet", "origin", "test"]);

      expect(await repository.hasCommit(remoteSha)).toBe(false);
      expect(await repository.verifyAncestry(remoteSha, "origin/test")).toBe(false);
      expect(await repository.fetchBranch({ branch: "test" })).toBe(remoteSha);
      expect(await repository.hasCommit(remoteSha)).toBe(true);
      expect(await repository.verifyAncestry(remoteSha, "origin/test")).toBe(true);
      expect(await repository.hasCommit("not-a-sha")).toBe(false);
      await expect(repository.fetchBranch({ branch: "missing-branch" })).rejects.toMatchObject({ code: "remote_fetch_failed", retryable: true });
      await expect(repository.fetchBranch({ branch: "--upload-pack=evil" })).rejects.toMatchObject({ code: "invalid_ref_name" });
    } finally {
      await workspace.cleanup();
    }
  });
});
