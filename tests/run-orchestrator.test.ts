import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/index.js";
import { BuildService } from "../src/build/index.js";
import { HumanGateService, PreviewService, createEnvironment } from "../src/environments/index.js";
import { ReleaseService, RepositoryDocumentationGate, VerificationRunner } from "../src/gates/index.js";
import { GitRepository } from "../src/git/git-repository.js";
import { FactoryError } from "../src/errors/factory-error.js";
import { RunOrchestrator } from "../src/orchestrator/index.js";
import { WorkRepository } from "../src/persistence/work.js";
import { QaService } from "../src/qa/index.js";
import { ReviewService } from "../src/review/index.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { FakeLauncher, fakeFetch } from "./helpers/environments.js";
import { RoleProvider, attempt } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

const CRITERION = "The orders page offers a CSV download";

const buildResult = {
  implementation_summary: "Added the export endpoint",
  acceptance_claims: [{ criterion: CRITERION, implementation: "export.ts", evidence: ["export.ts:1"] }],
  decisions: [],
};

interface HarnessOptions {
  documentation?: boolean;
  qaFails?: boolean;
  buildFailures?: number;
  buildFailureRetryable?: boolean;
  maxAttemptsPerRole?: number;
  retryDelayMs?: number;
}

async function createHarness(options: HarnessOptions = {}) {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  if (options.documentation !== false) {
    await mkdir(resolve(repositoryPath, "docs/user"), { recursive: true });
    await mkdir(resolve(repositoryPath, "docs/technical"), { recursive: true });
    await writeFile(resolve(repositoryPath, "docs/user/guide.md"), "# Guide\n");
    await writeFile(resolve(repositoryPath, "docs/technical/overview.md"), "# Overview\n");
    await execFileAsync("git", ["-C", repositoryPath, "add", "docs"]);
    await execFileAsync("git", ["-C", repositoryPath, "commit", "-m", "Add documentation"]);
  }
  await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);

  const git = new GitRepository({ repositoryPath });
  const work = new WorkRepository(database.database);
  const item = work.createDraftWorkItem({
    id: "orchestrator-item",
    projectId: "project-1",
    title: "Add CSV export",
    body: "Users need CSV export",
    acceptanceCriteria: [CRITERION],
    kind: "feature",
  });
  work.attachIssue({ id: item.id, issueNumber: 4545 });
  work.authorizeReady(item.id);

  const build = new BuildService(database.repository, work, database.workflow, git);
  const started = await build.startRun({
    projectId: "project-1",
    workItemId: item.id,
    productionBranch: "master",
    testBranch: "test",
    verificationCommands: ["pnpm test"],
    configHash: "f".repeat(64),
    skillBundleVersion: "bundle-1",
    policyVersion: "policy-1",
  });

  const launcher = new FakeLauncher();
  const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
  const environment = await createEnvironment({
    adapter: "existing_command",
    reuse_running: false,
    start_if_needed: true,
    stop_policy: "only_owned",
    url: "http://127.0.0.1:4321",
    healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
    config: { command: ["./scripts/dev"], start_timeout_seconds: 5 },
  }, { fetch: impl, launcher });
  const previews = new PreviewService(database.repository, database.workflow, environment);
  const gates = new HumanGateService(database.repository, database.workflow, previews);
  const documentation = new RepositoryDocumentationGate(git, { user: "docs/user", technical: "docs/technical", assets: "docs/assets" });
  const github = new StubGitHubProvider();
  const release = new ReleaseService(database.repository, database.workflow, git, github, documentation, new VerificationRunner(resolve(gitWorkspace.root, "artifacts")));

  let buildAttempts = 0;
  const provider = new RoleProvider({
    build: async (task) => {
      buildAttempts += 1;
      if (buildAttempts <= (options.buildFailures ?? 0)) {
        throw new FactoryError({
          code: "provider_rate_limited",
          message: "Provider quota exhausted for this attempt",
          retryable: options.buildFailureRetryable ?? true,
          details: { retryAfterMs: 0 },
        });
      }
      await writeFile(resolve(task.workspace_path, "export.ts"), "export const csv = true;\n");
      return attempt(task, { result: buildResult });
    },
    qa: (task) => attempt(task, {
      result: {
        acceptance_results: [{ criterion: CRITERION, status: options.qaFails ? "failed" : "passed", tests: ["pnpm test"], evidence: [] }],
        test_gaps: [],
      },
    }),
    security_review: (task) => attempt(task, {
      result: { scope: { base_sha: String(task.inputs.base_sha), head_sha: String(task.inputs.head_sha), files_reviewed: ["export.ts"] }, findings: [] },
    }),
    review: (task) => attempt(task, {
      result: {
        hypotheses: [{ statement: "Export is tenant scoped", verdict: "confirmed", evidence: ["export.ts:1"] }],
        prior_findings: [],
        findings: [],
        verification: [{ command: "pnpm test", result: "passed", evidence: "48 passed" }],
        conclusion: "approved",
      },
    }),
  });

  const orchestrator = new RunOrchestrator(
    database.repository,
    work,
    database.workflow,
    git,
    { build, qa: new QaService(database.repository, work, database.workflow, git), review: new ReviewService(database.repository, work, database.workflow, git), previews, gates, release },
    {
      project,
      providers: { build: provider, qa: provider, security: provider, review: provider },
      preview: { reuseRunning: false, startIfNeeded: true },
      testIntegration: { mode: "direct_merge", autoMerge: true },
      verificationCommands: [{ id: "noop", command: "exit 0", timeout_seconds: 10 }],
      documentation,
      ...(options.maxAttemptsPerRole ? { maxAttemptsPerRole: options.maxAttemptsPerRole } : {}),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    },
  );
  return { database, gitWorkspace, git, work, github, release, orchestrator, launcher, runId: started.run.id, buildAttempts: () => buildAttempts };
}

async function cleanup(harness: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await harness.database.cleanup();
  await harness.gitWorkspace.cleanup();
}

describe("RunOrchestrator", () => {
  it("runs build, QA, review, preview and documentation, then stops at the local approval", async () => {
    const harness = await createHarness();
    try {
      const result = await harness.orchestrator.advance(harness.runId);
      expect(result).toMatchObject({ state: "local_approval", stop: "human_gate" });
      expect(result.steps).toEqual(["build", "qa", "review", "preview", "documentation"]);
      expect(harness.launcher.started).toHaveLength(1);
      expect(harness.database.database.prepare("SELECT COUNT(*) AS count FROM evidence").get()).toMatchObject({ count: 1 });
      const lease = harness.database.repository.getRun(harness.runId);
      expect(lease.state).toBe("local_approval");
      expect(lease.masterPrNumber).toBeNull();
    } finally {
      await cleanup(harness);
    }
  });

  it("reaches the production pull request and completes only after a human merge", async () => {
    const harness = await createHarness();
    try {
      await harness.orchestrator.advance(harness.runId);
      harness.orchestrator.approveLocal({ runId: harness.runId, actorId: "user-1", approvalId: "approval-local" });
      const waiting = await harness.orchestrator.advance(harness.runId);
      expect(waiting).toMatchObject({ state: "awaiting_master_merge", stop: "human_gate" });
      expect(waiting.steps).toEqual(["test_integration", "test_verification", "master_pr"]);
      const run = harness.database.repository.getRun(harness.runId);
      expect(run.masterPrNumber).toBeGreaterThan(0);
      expect((await harness.github.getPullRequest(run.masterPrNumber!)).baseRefName).toBe("master");
      expect((await harness.github.getPullRequest(run.masterPrNumber!)).state).toBe("OPEN");

      const mergeSha = await harness.git.mergeFeatureIntoTest({
        featureWorktreePath: harness.git.worktreePathFor(harness.runId),
        testBranch: "master",
        expectedHeadSha: run.headSha!,
      });
      harness.github.simulateHumanMerge(run.masterPrNumber!, mergeSha);
      await harness.release.completeMaster({ runId: harness.runId, mergeCommitSha: mergeSha, approvalId: "approval-master", actorId: "user-1" });
      const finished = await harness.orchestrator.advance(harness.runId);
      expect(finished).toMatchObject({ state: "done", stop: "completed" });
    } finally {
      await cleanup(harness);
    }
  });

  it("returns a failed criterion to build instead of continuing", async () => {
    const harness = await createHarness({ qaFails: true });
    try {
      const result = await harness.orchestrator.advance(harness.runId);
      expect(result).toMatchObject({ state: "building", stop: "changes_requested" });
      expect(result.steps).toEqual(["build"]);
    } finally {
      await cleanup(harness);
    }
  });

  it("stops before approval when documentation is missing", async () => {
    const harness = await createHarness({ documentation: false });
    try {
      const result = await harness.orchestrator.advance(harness.runId);
      expect(result).toMatchObject({ state: "documentation", stop: "waiting" });
      expect(harness.database.workflow.getRun(harness.runId).headSha).not.toBeNull();
    } finally {
      await cleanup(harness);
    }
  });

  it("retries a retryable provider failure within maxAttemptsPerRole", async () => {
    const harness = await createHarness({ buildFailures: 1, maxAttemptsPerRole: 2, retryDelayMs: 0 });
    try {
      const result = await harness.orchestrator.advance(harness.runId);
      expect(result).toMatchObject({ state: "local_approval", stop: "human_gate" });
      expect(harness.buildAttempts()).toBe(2);
    } finally {
      await cleanup(harness);
    }
  });

  it("stops after exhausting the retry budget and never retries a non-retryable failure", async () => {
    const exhausted = await createHarness({ buildFailures: 5, maxAttemptsPerRole: 3, retryDelayMs: 0 });
    try {
      const result = await exhausted.orchestrator.advance(exhausted.runId);
      expect(result).toMatchObject({ state: "building", stop: "failed", error: { code: "provider_rate_limited" } });
      expect(exhausted.buildAttempts()).toBe(3);
    } finally {
      await cleanup(exhausted);
    }

    const permanent = await createHarness({ buildFailures: 1, buildFailureRetryable: false, maxAttemptsPerRole: 3, retryDelayMs: 0 });
    try {
      const result = await permanent.orchestrator.advance(permanent.runId);
      expect(result).toMatchObject({ state: "building", stop: "failed" });
      expect(permanent.buildAttempts()).toBe(1);
    } finally {
      await cleanup(permanent);
    }
  });
});
