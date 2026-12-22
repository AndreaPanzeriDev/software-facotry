import { dirname, resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import type { PullRequest } from "../adapters/github/types.js";
import type { GitRepository } from "../git/git-repository.js";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import type { RunRepository } from "../persistence/runs.js";
import { runRemoteOperation } from "../remote/operations.js";
import type { WorkflowService } from "../workflow/service.js";
import { VerificationRunner, type VerificationCommand, type VerificationResult } from "./verification.js";
import type { DocumentationVerifier } from "./documentation.js";

export interface TestIntegrationResult {
  status: "integrated" | "waiting";
  mergeSha?: string;
  pullRequest?: PullRequest;
}

export interface MasterPrResult {
  status: "ready" | "verification_failed";
  pullRequest?: PullRequest;
  verification?: VerificationResult;
}

export class ReleaseService {
  constructor(
    private readonly repository: RunRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
    private readonly github: GitHubReader & GitHubWriter,
    private readonly documentation: DocumentationVerifier,
    private readonly verificationRunner: VerificationRunner,
  ) {}

  async integrateTest(input: {
    runId: string;
    featureWorktreePath: string;
    mode: "pull_request" | "direct_merge";
    testBranch?: string;
    autoMerge?: boolean;
    title: string;
    body: string;
  }): Promise<TestIntegrationResult> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "test_integration") {
      throw new FactoryError({ code: "invalid_test_integration_state", message: `Cannot integrate test from ${run.state}` });
    }
    const headSha = this.requireHead(run.headSha);
    const testBranch = input.testBranch ?? run.testBranch;
    if (input.mode === "direct_merge") {
      const mergeSha = await runRemoteOperation(this.repository, {
        key: `${run.id}:direct-test-merge:${headSha}`,
        type: "direct_test_merge",
        runId: run.id,
        payload: { headSha, testBranch },
        expectedHeadSha: headSha,
        execute: async () => this.git.mergeFeatureIntoTest({
          featureWorktreePath: input.featureWorktreePath,
          testBranch,
          expectedHeadSha: headSha,
        }),
        reference: (mergeSha) => mergeSha,
      });
      await this.recordTestMerge(run.id, testBranch, mergeSha);
      return { status: "integrated", mergeSha };
    }

    const prNumber = await runRemoteOperation(this.repository, {
      key: `${run.id}:create-test-pr:${headSha}`,
      type: "create_test_pr",
      runId: run.id,
      payload: { headSha, testBranch, title: input.title, body: input.body },
      expectedHeadSha: headSha,
      execute: async (operation) => this.github.createPullRequest({
        title: input.title,
        body: input.body,
        baseRefName: testBranch,
        headRefName: await this.git.currentBranch(input.featureWorktreePath),
        headRefOid: headSha,
        // GitHub refuses to merge a draft pull request; an automatic test merge needs a ready one.
        draft: input.autoMerge === false,
      }, operation),
      reference: (pullRequest) => String(pullRequest.number),
    });
    const pullRequest = await this.github.getPullRequest(Number(prNumber));
    if (input.autoMerge === false && pullRequest.state !== "MERGED") return { status: "waiting", pullRequest };
    if (input.autoMerge === false && pullRequest.mergeCommitOid) {
      // A human merged the test pull request while the run was waiting for it.
      await this.recordTestMerge(run.id, testBranch, pullRequest.mergeCommitOid);
      return { status: "integrated", mergeSha: pullRequest.mergeCommitOid, pullRequest };
    }
    if (pullRequest.state === "OPEN" && pullRequest.draft) {
      // A pull request created earlier as a draft (or by an older version) must be marked
      // ready before GitHub accepts the merge.
      await runRemoteOperation(this.repository, {
        key: `${run.id}:test-pr-ready:${prNumber}:${headSha}`,
        type: "mark_test_pr_ready",
        runId: run.id,
        payload: { prNumber, headSha },
        expectedHeadSha: headSha,
        execute: (operation) => this.github.updatePullRequest(Number(prNumber), { draft: false }, operation),
        reference: () => String(prNumber),
      });
    }

    const mergeSha = await runRemoteOperation(this.repository, {
      key: `${run.id}:merge-test-pr:${prNumber}:${headSha}`,
      type: "merge_test_pr",
      runId: run.id,
      payload: { prNumber, headSha },
      expectedHeadSha: headSha,
      execute: async (operation) => {
        const result = await this.github.mergeTestPullRequest(Number(prNumber), operation);
        const merged = await this.github.getPullRequest(Number(prNumber));
        if (merged.state !== "MERGED" || merged.mergeCommitOid !== result.mergeCommitOid) {
          throw new FactoryError({ code: "test_merge_unverified", message: "The test pull request is not confirmed as merged" });
        }
        return result;
      },
      reference: (result) => result.mergeCommitOid,
    });
    const merged = await this.github.getPullRequest(Number(prNumber));
    if (merged.state !== "MERGED" || merged.mergeCommitOid !== mergeSha) {
      throw new FactoryError({ code: "test_merge_unverified", message: "The test pull request is not confirmed as merged" });
    }
    await this.recordTestMerge(run.id, testBranch, mergeSha);
    return { status: "integrated", mergeSha, pullRequest: merged };
  }

  /** Fetches the test branch and proves the merge commit is reachable from it before advancing. */
  private async recordTestMerge(runId: string, testBranch: string, mergeSha: string): Promise<void> {
    await this.git.fetchBranch({ branch: testBranch });
    if (!(await this.git.verifyAncestry(mergeSha, `origin/${testBranch}`))) {
      throw new FactoryError({
        code: "test_merge_unverified",
        message: `The test merge ${mergeSha} is not reachable from origin/${testBranch}`,
        details: { mergeSha, testBranch },
      });
    }
    this.workflow.dispatch("TEST_INTEGRATED", runId, { testMergeSha: mergeSha, verifiedRemote: true });
  }

  async verifyTest(input: {
    runId: string;
    featureWorktreePath: string;
    commands: VerificationCommand[];
  }): Promise<VerificationResult> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "test_verification") {
      throw new FactoryError({ code: "invalid_test_verification_state", message: `Cannot verify test from ${run.state}` });
    }
    const mergeSha = run.testMergeSha;
    if (!mergeSha) throw new FactoryError({ code: "test_merge_missing", message: "No test merge is registered" });
    if (input.commands.length === 0) throw new FactoryError({ code: "verification_commands_required", message: "Test verification requires at least one command" });
    await this.git.fetchBranch({ branch: run.testBranch });
    if (!(await this.git.verifyAncestry(mergeSha, `origin/${run.testBranch}`))) {
      throw new FactoryError({
        code: "test_merge_unverified",
        message: `The test merge ${mergeSha} is not reachable from origin/${run.testBranch}`,
        details: { mergeSha, testBranch: run.testBranch },
      });
    }
    const worktree = await this.git.createDetachedWorktree({
      worktreePath: resolve(dirname(input.featureWorktreePath), `verify-${run.id}`),
      commitSha: mergeSha,
    });
    let result: VerificationResult;
    try {
      result = await this.verificationRunner.run({
        git: this.git,
        worktreePath: worktree,
        runId: run.id,
        stage: "test_verification",
        commands: input.commands,
      });
    } finally {
      await this.git.removeWorktree(worktree);
    }
    if (result.passed) this.workflow.dispatch("TEST_PASSED", run.id, { verificationPassed: true });
    return result;
  }

  async openMasterPr(input: {
    runId: string;
    featureWorktreePath: string;
    productionBranch?: string;
    commands: VerificationCommand[];
    title: string;
    body: string;
  }): Promise<MasterPrResult> {
    const run = this.repository.getRun(input.runId);
    if (run.state === "awaiting_master_merge") {
      return { status: "ready", pullRequest: await this.github.getPullRequest(run.masterPrNumber!) };
    }
    if (run.state !== "master_pr") {
      throw new FactoryError({ code: "invalid_master_pr_state", message: `Cannot open the master PR from ${run.state}` });
    }
    const headSha = this.requireHead(run.headSha);
    const productionBranch = input.productionBranch ?? run.baseBranch;
    if (input.commands.length === 0) throw new FactoryError({ code: "verification_commands_required", message: "Master PR verification requires at least one command" });
    const documentation = await this.documentation.assess(run.id, headSha);
    if (!documentation.user || !documentation.technical || documentation.visualEvidence === "missing") {
      throw new FactoryError({
        code: "documentation_required",
        message: documentation.reason ?? "User, technical and visual documentation requirements are not satisfied",
      });
    }

    // The merge preview must start from the current production branch, including merges
    // made on GitHub since this clone last fetched.
    await this.git.fetchBranch({ branch: productionBranch });
    const preview = await this.git.createMergePreview({
      featureWorktreePath: input.featureWorktreePath,
      baseBranch: productionBranch,
      expectedHeadSha: headSha,
    });
    let verification: VerificationResult;
    try {
      verification = await this.verificationRunner.run({
        git: this.git,
        worktreePath: preview.path,
        runId: run.id,
        stage: "master_pr",
        commands: input.commands,
      });
    } finally {
      await this.git.removeWorktree(preview.path);
    }
    if (!verification.passed) return { status: "verification_failed", verification };

    const prNumber = await runRemoteOperation(this.repository, {
      key: `${run.id}:create-master-pr:${headSha}`,
      type: "create_master_pr",
      runId: run.id,
      payload: { headSha, productionBranch, title: input.title, body: input.body },
      expectedHeadSha: headSha,
      execute: async (operation) => this.github.createPullRequest({
        title: input.title,
        body: input.body,
        baseRefName: productionBranch,
        headRefName: await this.git.currentBranch(input.featureWorktreePath),
        headRefOid: headSha,
        draft: false,
      }, operation),
      reference: (pullRequest) => String(pullRequest.number),
    });
    const pullRequest = await this.github.getPullRequest(Number(prNumber));
    this.workflow.dispatch("MASTER_PR_READY", run.id, {
      prNumber: pullRequest.number,
      prUrl: pullRequest.url,
    });
    return { status: "ready", pullRequest, verification };
  }

  async completeMaster(input: {
    runId: string;
    productionBranch?: string;
    mergeCommitSha: string;
    approvalId: string;
    actorId: string;
  }): Promise<void> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "awaiting_master_merge") {
      throw new FactoryError({ code: "invalid_master_merge_state", message: `Cannot complete master from ${run.state}` });
    }
    const productionBranch = input.productionBranch ?? run.baseBranch;
    const pullRequest = await this.github.getPullRequest(run.masterPrNumber!);
    if (pullRequest.state !== "MERGED" || pullRequest.mergeCommitOid !== input.mergeCommitSha) {
      throw new FactoryError({ code: "master_merge_unverified", message: "The master pull request is not confirmed as merged with this commit" });
    }
    // The human merge happened on GitHub: fetch production before checking the local
    // remote-tracking ref, otherwise a fresh merge commit is never found.
    await this.git.fetchBranch({ branch: productionBranch });
    if (!(await this.git.verifyAncestry(input.mergeCommitSha, `origin/${productionBranch}`))) {
      throw new FactoryError({ code: "master_merge_unverified", message: "The merge commit is not reachable from master" });
    }
    this.workflow.dispatch("MASTER_MERGED", run.id, {
      approvalId: input.approvalId,
      actorId: input.actorId,
      actorType: "github",
      mergeCommitSha: input.mergeCommitSha,
      verifiedOnMaster: true,
    });
  }

  private requireHead(headSha: string | null): string {
    if (!headSha) throw new FactoryError({ code: "head_missing", message: "Run HEAD is required" });
    return headSha;
  }

}
