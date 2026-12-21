import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import { ReleaseService } from "../src/gates/release-service.js";
import { StubDocumentationVerifier } from "../src/gates/documentation.js";
import { VerificationRunner } from "../src/gates/verification.js";
import { GitRepository } from "../src/git/git-repository.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

async function createReleaseHarness(documentation = { user: true, technical: true, visualEvidence: "present" as const }) {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  await promisify(execFile)("git", ["-C", repositoryPath, "branch", "test", "master"]);
  const git = new GitRepository({ repositoryPath });
  const worktree = await git.createWorktree({
    worktreePath: resolve(repositoryPath, ".factory/worktrees/run-1"),
    branch: "factory/run-1",
  });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(resolve(worktree.path, "feature.txt"), "feature\n");
  const featureHead = await git.commit({ worktreePath: worktree.path, paths: ["feature.txt"], message: "Add feature" });
  await git.push({ worktreePath: worktree.path });
  const workflow = database.workflow;
  workflow.registerHeadChange("run-1", featureHead);
  workflow.dispatch("PREFLIGHT_PASSED", "run-1");
  workflow.dispatch("BUILD_COMPLETED", "run-1", { headSha: featureHead });
  workflow.dispatch("QA_PASSED", "run-1", { headSha: featureHead });
  workflow.dispatch("REVIEW_PASSED", "run-1", { headSha: featureHead });
  workflow.dispatch("PREVIEW_READY", "run-1", { headSha: featureHead });
  workflow.dispatch("DOCS_REVIEW_PASSED", "run-1", { headSha: featureHead });
  workflow.dispatch("LOCAL_APPROVED", "run-1", { approvalId: "approval-local", actorId: "user-1", actorType: "user", headSha: featureHead });
  const github = new StubGitHubProvider();
  const release = new ReleaseService(
    database.repository,
    workflow,
    git,
    github,
    new StubDocumentationVerifier(documentation),
    new VerificationRunner(resolve(gitWorkspace.root, "artifacts")),
  );
  return { database, gitWorkspace, git, github, release, worktree, featureHead };
}

async function cleanup(input: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await input.database.cleanup();
  await input.gitWorkspace.cleanup();
}

describe("ReleaseService", () => {
  it("integrates a feature into test through direct merge", async () => {
    const harness = await createReleaseHarness();
    try {
      const result = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "direct_merge",
        title: "Feature",
        body: "Feature body",
      });
      expect(result.status).toBe("integrated");
      expect(harness.database.workflow.getRun("run-1")).toMatchObject({ state: "test_verification", testMergeSha: result.mergeSha });
      expect(await harness.git.verifyAncestry(result.mergeSha!, "origin/test")).toBe(true);
      expect(await harness.git.verifyAncestry(result.mergeSha!, "master")).toBe(false);
    } finally {
      await cleanup(harness);
    }
  });

  it("creates a test PR and can wait for a manual merge", async () => {
    const harness = await createReleaseHarness();
    try {
      const result = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "pull_request",
        autoMerge: false,
        title: "Feature",
        body: "Feature body",
      });
      expect(result.status).toBe("waiting");
      expect(result.pullRequest?.baseRefName).toBe("test");
      expect(harness.database.workflow.getRun("run-1").state).toBe("test_integration");
    } finally {
      await cleanup(harness);
    }
  });

  it("merges a test PR when allowed", async () => {
    const harness = await createReleaseHarness();
    try {
      const result = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "pull_request",
        autoMerge: true,
        title: "Feature",
        body: "Feature body",
      });
      expect(result.status).toBe("integrated");
      expect(result.pullRequest?.state).toBe("MERGED");
      expect(harness.database.workflow.getRun("run-1").state).toBe("test_verification");
    } finally {
      await cleanup(harness);
    }
  });

  it("runs test verification and opens the master PR only after green checks", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      const verification = await harness.release.verifyTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }],
      });
      expect(verification.passed).toBe(true);
      expect(harness.database.workflow.getRun("run-1").state).toBe("master_pr");
      const result = await harness.release.openMasterPr({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }],
        title: "Feature",
        body: "Feature body",
      });
      expect(result.status).toBe("ready");
      expect(result.pullRequest).toMatchObject({ baseRefName: "master", state: "OPEN" });
      expect(harness.database.workflow.getRun("run-1")).toMatchObject({ state: "awaiting_master_merge", masterPrNumber: result.pullRequest?.number });
    } finally {
      await cleanup(harness);
    }
  });

  it("does not open the master PR when verification fails", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      const result = await harness.release.openMasterPr({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        commands: [{ id: "failure", command: "exit 1", timeout_seconds: 10 }],
        title: "Feature",
        body: "Feature body",
      });
      expect(result.status).toBe("verification_failed");
      await access(result.verification!.results[0]!.logPath);
      expect(harness.database.workflow.getRun("run-1").state).toBe("master_pr");
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects an empty master verification command list", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      await expect(harness.release.openMasterPr({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [], title: "Feature", body: "Feature body" }))
        .rejects.toMatchObject({ code: "verification_commands_required" });
    } finally {
      await cleanup(harness);
    }
  });

  it("blocks the master PR when documentation is incomplete", async () => {
    const harness = await createReleaseHarness({ user: false, technical: true, visualEvidence: "present" });
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      await expect(harness.release.openMasterPr({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }], title: "Feature", body: "Feature body" }))
        .rejects.toMatchObject({ code: "documentation_required" });
    } finally {
      await cleanup(harness);
    }
  });

  it("does not retry an unknown master PR operation", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      harness.github.failNextMutation("createPullRequest", "unknown");
      await expect(harness.release.openMasterPr({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }], title: "Feature", body: "Feature body" }))
        .rejects.toMatchObject({ code: "remote_response_lost" });
      await expect(harness.release.openMasterPr({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }], title: "Feature", body: "Feature body" }))
        .rejects.toMatchObject({ code: "remote_operation_unknown" });
      expect(harness.github.calls.filter((call) => call.method === "createPullRequest")).toHaveLength(1);
    } finally {
      await cleanup(harness);
    }
  });

  it("completes only after a human merge is confirmed on master", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      const result = await harness.release.openMasterPr({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }], title: "Feature", body: "Feature body" });
      const mergeSha = await harness.git.mergeFeatureIntoTest({ featureWorktreePath: harness.worktree.path, testBranch: "master", expectedHeadSha: harness.featureHead });
      harness.github.simulateHumanMerge(result.pullRequest!.number, mergeSha);
      await harness.release.completeMaster({ runId: "run-1", mergeCommitSha: mergeSha, approvalId: "approval-master", actorId: "user-1" });
      expect(harness.database.workflow.getRun("run-1")).toMatchObject({ state: "done", mergeCommitSha: mergeSha });
    } finally {
      await cleanup(harness);
    }
  });
});
