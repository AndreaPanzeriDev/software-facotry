import { execFile } from "node:child_process";
import { access, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import type { MergeResult, OperationContext } from "../src/adapters/github/types.js";
import { FactoryError } from "../src/errors/factory-error.js";
import { ReleaseService } from "../src/gates/release-service.js";
import { StubDocumentationVerifier } from "../src/gates/documentation.js";
import { VerificationRunner } from "../src/gates/verification.js";
import { GitRepository } from "../src/git/git-repository.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
}

async function withRemoteClone<T>(workspaceRoot: string, action: (clone: string) => Promise<T>): Promise<T> {
  const clone = await mkdtemp(join(workspaceRoot, "github-sim-"));
  await execFileAsync("git", ["clone", "--quiet", join(workspaceRoot, "remote.git"), clone]);
  await git(clone, ["config", "user.name", "GitHub"]);
  await git(clone, ["config", "user.email", "github@example.invalid"]);
  return action(clone);
}

/** What GitHub does server-side when a test pull request is merged with squash. */
async function squashMergeFeatureIntoTest(workspaceRoot: string, featureBranch: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "test", "origin/test"]);
    await git(clone, ["merge", "--quiet", "--squash", `origin/${featureBranch}`]);
    await git(clone, ["commit", "-q", "-m", "Merge pull request"]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "test"]);
    return sha;
  });
}

/** What a human does on GitHub when merging the production pull request. */
async function mergeFeatureIntoRemoteMaster(workspaceRoot: string, featureBranch: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "master", "origin/master"]);
    await git(clone, ["merge", "--quiet", "--no-ff", `origin/${featureBranch}`, "-m", "Merge pull request"]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "master"]);
    return sha;
  });
}

async function commitOnRemoteMaster(workspaceRoot: string, file: string, content: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "master", "origin/master"]);
    await writeFile(resolve(clone, file), content);
    await git(clone, ["add", file]);
    await git(clone, ["commit", "-q", "-m", `Update ${file}`]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "master"]);
    return sha;
  });
}

/** A GitHub stub whose test merge really creates the squash commit on the bare remote. */
class RemoteMergingGitHub extends StubGitHubProvider {
  constructor(private readonly squash: () => Promise<string>) {
    super("example-org/portal");
  }

  override async mergeTestPullRequest(number: number, _operation: OperationContext): Promise<MergeResult> {
    const pullRequest = await this.getPullRequest(number);
    if (pullRequest.draft) {
      throw new FactoryError({ code: "gh_command_failed", message: "Pull Request is still a draft" });
    }
    const mergeCommitOid = await this.squash();
    this.simulateHumanMerge(number, mergeCommitOid);
    return { number, state: "MERGED", mergeCommitOid };
  }
}

async function createReleaseHarness(
  documentation = { user: true, technical: true, visualEvidence: "present" as const },
  options: { merging?: boolean } = {},
) {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  await git(repositoryPath, ["branch", "test", "master"]);
  await git(repositoryPath, ["push", "--quiet", "origin", "test"]);
  const gitRepository = new GitRepository({ repositoryPath });
  const worktree = await gitRepository.createWorktree({
    worktreePath: resolve(repositoryPath, ".factory/worktrees/run-1"),
    branch: "factory/run-1",
  });
  await writeFile(resolve(worktree.path, "feature.txt"), "feature\n");
  const featureHead = await gitRepository.commit({ worktreePath: worktree.path, paths: ["feature.txt"], message: "Add feature" });
  await gitRepository.push({ worktreePath: worktree.path });
  const workflow = database.workflow;
  workflow.registerHeadChange("run-1", featureHead);
  workflow.dispatch("PREFLIGHT_PASSED", "run-1");
  workflow.dispatch("BUILD_COMPLETED", "run-1", { headSha: featureHead });
  workflow.dispatch("QA_PASSED", "run-1", { headSha: featureHead });
  workflow.dispatch("REVIEW_PASSED", "run-1", { headSha: featureHead });
  workflow.dispatch("PREVIEW_READY", "run-1", { headSha: featureHead });
  workflow.dispatch("DOCS_REVIEW_PASSED", "run-1", { headSha: featureHead });
  workflow.dispatch("LOCAL_APPROVED", "run-1", { approvalId: "approval-local", actorId: "user-1", actorType: "user", headSha: featureHead });
  const github: StubGitHubProvider = options.merging
    ? new RemoteMergingGitHub(() => squashMergeFeatureIntoTest(gitWorkspace.root, "factory/run-1"))
    : new StubGitHubProvider("example-org/portal");
  const release = new ReleaseService(
    database.repository,
    workflow,
    gitRepository,
    github,
    new StubDocumentationVerifier(documentation),
    new VerificationRunner(resolve(gitWorkspace.root, "artifacts")),
  );
  return { database, gitWorkspace, git: gitRepository, github, release, worktree, featureHead };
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
    const harness = await createReleaseHarness(undefined, { merging: true });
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

  it("marks an existing draft test PR ready before an automatic merge", async () => {
    const harness = await createReleaseHarness(undefined, { merging: true });
    try {
      const waiting = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "pull_request",
        autoMerge: false,
        title: "Feature",
        body: "Feature body",
      });
      expect(waiting.status).toBe("waiting");
      expect(waiting.pullRequest?.draft).toBe(true);

      const merged = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "pull_request",
        autoMerge: true,
        title: "Feature",
        body: "Feature body",
      });
      expect(merged).toMatchObject({ status: "integrated" });
      expect(merged.pullRequest).toMatchObject({ state: "MERGED", draft: false });
      expect(harness.database.workflow.getRun("run-1").state).toBe("test_verification");
    } finally {
      await cleanup(harness);
    }
  });

  it("fetches the server-side squash merge before verifying the test branch", async () => {
    const harness = await createReleaseHarness(undefined, { merging: true });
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
      // The merge commit was created by another clone, so it exists locally only because the Core fetched it.
      expect(await harness.git.hasCommit(result.mergeSha!)).toBe(true);

      const verification = await harness.release.verifyTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        commands: [{ id: "feature", command: "test -f feature.txt", timeout_seconds: 10 }],
      });
      expect(verification.passed).toBe(true);
      expect(harness.database.workflow.getRun("run-1").state).toBe("master_pr");
    } finally {
      await cleanup(harness);
    }
  });

  it("integrates a test PR that a human merged while the run was waiting", async () => {
    const harness = await createReleaseHarness();
    try {
      const waiting = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "pull_request",
        autoMerge: false,
        title: "Feature",
        body: "Feature body",
      });
      expect(waiting.status).toBe("waiting");
      const mergeSha = await squashMergeFeatureIntoTest(harness.gitWorkspace.root, "factory/run-1");
      harness.github.simulateHumanMerge(waiting.pullRequest!.number, mergeSha);

      const resumed = await harness.release.integrateTest({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        mode: "pull_request",
        autoMerge: false,
        title: "Feature",
        body: "Feature body",
      });
      expect(resumed).toMatchObject({ status: "integrated", mergeSha });
      expect(harness.database.workflow.getRun("run-1")).toMatchObject({ state: "test_verification", testMergeSha: mergeSha });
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

  it("checks the production pull request against the latest remote master", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      const remoteMaster = await commitOnRemoteMaster(harness.gitWorkspace.root, "release.txt", "released\n");
      expect(await harness.git.hasCommit(remoteMaster)).toBe(false);

      const result = await harness.release.openMasterPr({
        runId: "run-1",
        featureWorktreePath: harness.worktree.path,
        commands: [{ id: "production", command: "test -f release.txt && test -f feature.txt", timeout_seconds: 10 }],
        title: "Feature",
        body: "Feature body",
      });
      expect(result.status).toBe("ready");
      expect(await harness.git.verifyAncestry(remoteMaster, "origin/master")).toBe(true);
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

  it("fetches production before confirming a human merge done on GitHub", async () => {
    const harness = await createReleaseHarness();
    try {
      await harness.release.integrateTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, mode: "direct_merge", title: "Feature", body: "Feature body" });
      await harness.release.verifyTest({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }] });
      const result = await harness.release.openMasterPr({ runId: "run-1", featureWorktreePath: harness.worktree.path, commands: [{ id: "success", command: "exit 0", timeout_seconds: 10 }], title: "Feature", body: "Feature body" });

      // The merge happens on GitHub, in another clone: the local repository has never seen this commit.
      const mergeSha = await mergeFeatureIntoRemoteMaster(harness.gitWorkspace.root, "factory/run-1");
      expect(await harness.git.hasCommit(mergeSha)).toBe(false);
      expect(await harness.git.verifyAncestry(mergeSha, "origin/master")).toBe(false);
      harness.github.simulateHumanMerge(result.pullRequest!.number, mergeSha);

      await expect(harness.release.completeMaster({ runId: "run-1", mergeCommitSha: "f".repeat(40), approvalId: "approval-wrong", actorId: "user-1" }))
        .rejects.toMatchObject({ code: "master_merge_unverified" });

      await harness.release.completeMaster({ runId: "run-1", mergeCommitSha: mergeSha, approvalId: "approval-master", actorId: "user-1" });
      expect(await harness.git.hasCommit(mergeSha)).toBe(true);
      expect(harness.database.workflow.getRun("run-1")).toMatchObject({ state: "done", mergeCommitSha: mergeSha });
    } finally {
      await cleanup(harness);
    }
  });
});
