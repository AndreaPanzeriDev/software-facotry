import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GitRepository } from "../src/git/git-repository.js";
import { WorkRepository } from "../src/persistence/work.js";
import { QaService } from "../src/qa/index.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { RoleProvider, artifact, attempt } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

const CRITERION = "The orders page offers a CSV download";

async function createQaHarness() {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  const git = new GitRepository({ repositoryPath });
  const work = new WorkRepository(database.database);
  const item = work.createDraftWorkItem({
    id: "qa-item",
    projectId: "project-1",
    title: "Add CSV export",
    body: "Users need CSV export",
    acceptanceCriteria: [CRITERION],
    kind: "feature",
  });
  work.attachIssue({ id: item.id, issueNumber: 4242 });
  const worktree = await git.createWorktree({
    worktreePath: git.worktreePathFor("run-qa"),
    branch: "factory/run-qa",
    baseBranch: "master",
  });
  const run = database.repository.createRun({
    id: "run-qa",
    workItemId: item.id,
    projectId: "project-1",
    baseBranch: "master",
    testBranch: "test",
    baseSha: worktree.baseSha,
    skillBundleVersion: "bundle-1",
    policyVersion: "policy-1",
    configHash: "f".repeat(64),
  });
  database.workflow.dispatch("PREFLIGHT_PASSED", run.id);
  database.workflow.dispatch("BUILD_COMPLETED", run.id, { headSha: worktree.baseSha });
  const qa = new QaService(database.repository, work, database.workflow, git);
  return { database, gitWorkspace, git, work, qa, runId: run.id, headSha: worktree.baseSha, worktreePath: worktree.path };
}

async function cleanup(harness: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await harness.database.cleanup();
  await harness.gitWorkspace.cleanup();
}

const passedCriteria = [{ criterion: CRITERION, status: "passed" as const, tests: ["pnpm test"], evidence: ["scratch/report.txt"] }];
const cleanSecurity = {
  scope: { base_sha: "c".repeat(40), head_sha: "a".repeat(40), files_reviewed: ["export.ts"] },
  findings: [],
};

function execute(harness: Awaited<ReturnType<typeof createQaHarness>>, qaProvider: RoleProvider, securityProvider: RoleProvider, privacyApproved = false) {
  return harness.qa.executeQa({ runId: harness.runId, qaProvider, securityProvider, project, privacyApproved });
}

describe("QaService", () => {
  it("passes, records evidence and advances to review", async () => {
    const harness = await createQaHarness();
    try {
      const qaProvider = new RoleProvider({
        qa: async (task) => {
          const scratch = String(task.inputs.scratch_path);
          await writeFile(resolve(scratch, "report.txt"), "all checks green\n");
          return attempt(task, {
            result: { plan: "independent plan", acceptance_results: passedCriteria, test_gaps: [] },
            artifacts: [artifact({ id: "evidence-qa-1", type: "screenshot", uri: resolve(scratch, "report.txt"), content: "all checks green\n", headSha: harness.headSha, privacy: "publishable" })],
          });
        },
      });
      const securityProvider = new RoleProvider({
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      const outcome = await execute(harness, qaProvider, securityProvider);
      expect(outcome.status).toBe("passed");
      expect(outcome.findings).toHaveLength(0);
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("review");
      expect(harness.database.database.prepare("SELECT type, privacy, head_sha FROM evidence").get())
        .toMatchObject({ type: "screenshot", privacy: "review_required", head_sha: harness.headSha });
      expect(qaProvider.prompts[0]).toContain("factory-qa");
      expect(qaProvider.prompts[0]).toContain("softaworks:qa-test-planner");
      expect(securityProvider.prompts[0]).toContain("factory-security-review");
      expect(securityProvider.prompts[0]).toContain("super-board:pr-security-review");
    } finally {
      await cleanup(harness);
    }
  });

  it("keeps a screenshot publishable only with explicit privacy approval", async () => {
    const harness = await createQaHarness();
    try {
      const qaProvider = new RoleProvider({
        qa: async (task) => {
          const scratch = String(task.inputs.scratch_path);
          await writeFile(resolve(scratch, "shot.png"), "png-bytes\n");
          return attempt(task, {
            result: { acceptance_results: passedCriteria, test_gaps: [] },
            artifacts: [artifact({ id: "evidence-qa-2", type: "screenshot", uri: resolve(scratch, "shot.png"), content: "png-bytes\n", headSha: harness.headSha, privacy: "publishable", mediaType: "image/png" })],
          });
        },
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      await execute(harness, qaProvider, qaProvider, true);
      expect(harness.database.database.prepare("SELECT privacy FROM evidence WHERE id = 'evidence-qa-2'").get()).toMatchObject({ privacy: "publishable" });
    } finally {
      await cleanup(harness);
    }
  });

  it("returns a failed criterion to build with a blocking finding", async () => {
    const harness = await createQaHarness();
    try {
      const provider = new RoleProvider({
        qa: (task) => attempt(task, {
          result: { acceptance_results: [{ criterion: CRITERION, status: "failed", tests: ["pnpm test"], evidence: ["export.ts:1"] }], test_gaps: [] },
        }),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      const outcome = await execute(harness, provider, provider);
      expect(outcome.status).toBe("changes_requested");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("building");
      expect(harness.database.repository.listFindings(harness.runId)).toHaveLength(1);
      expect(harness.database.repository.listFindings(harness.runId)[0]).toMatchObject({ owner: "build", severity: "blocker", status: "open" });
    } finally {
      await cleanup(harness);
    }
  });

  it("does not advance when a criterion is unverified or not reported", async () => {
    const harness = await createQaHarness();
    try {
      const provider = new RoleProvider({
        qa: (task) => attempt(task, { result: { acceptance_results: [{ criterion: CRITERION, status: "unverified", tests: [], evidence: [] }], test_gaps: [] } }),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      const outcome = await execute(harness, provider, provider);
      expect(outcome.status).toBe("unverified");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("qa");

      const missing = new RoleProvider({
        qa: (task) => attempt(task, { result: { acceptance_results: [{ criterion: "something else", status: "passed", tests: [], evidence: [] }], test_gaps: [] } }),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      const second = await execute(harness, missing, provider);
      expect(second.status).toBe("unverified");
      expect(second.reasons.join(" ")).toContain("criterion not reported");
    } finally {
      await cleanup(harness);
    }
  });

  it("blocks on a high test gap and records lower gaps without blocking", async () => {
    const harness = await createQaHarness();
    try {
      const high = new RoleProvider({
        qa: (task) => attempt(task, { result: { acceptance_results: passedCriteria, test_gaps: [{ description: "no coverage for empty orders", severity: "high", witness: "orders=[]", needs_product_change: false }] } }),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      expect((await execute(harness, high, high)).status).toBe("changes_requested");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("building");
    } finally {
      await cleanup(harness);
    }

    const other = await createQaHarness();
    try {
      const low = new RoleProvider({
        qa: (task) => attempt(task, { result: { acceptance_results: passedCriteria, test_gaps: [{ description: "cosmetic copy", severity: "low", needs_product_change: false }] } }),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: other.headSha, head_sha: other.headSha } } }),
      });
      const outcome = await execute(other, low, low);
      expect(outcome.status).toBe("passed");
      expect(other.database.repository.listFindings(other.runId)).toHaveLength(1);
    } finally {
      await cleanup(other);
    }
  });

  it("blocks on a high-confidence security finding only", async () => {
    const harness = await createQaHarness();
    try {
      const finding = {
        category: "authorization_bypass",
        severity: "high" as const,
        confidence: 0.9,
        location: "export.ts:12",
        description: "missing ownership check",
        exploit_scenario: "user exports another tenant's orders",
        recommendation: "scope the query by tenant",
      };
      const blocked = new RoleProvider({
        qa: (task) => attempt(task, { result: { acceptance_results: passedCriteria, test_gaps: [] } }),
        security_review: (task) => attempt(task, { result: { scope: { base_sha: harness.headSha, head_sha: harness.headSha, files_reviewed: ["export.ts"] }, findings: [finding] } }),
      });
      const outcome = await execute(harness, blocked, blocked);
      expect(outcome.status).toBe("changes_requested");
      expect(outcome.reasons.join(" ")).toContain("security finding");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("building");
    } finally {
      await cleanup(harness);
    }

    const other = await createQaHarness();
    try {
      const weakFinding = {
        category: "authorization_bypass",
        severity: "medium" as const,
        confidence: 0.5,
        location: "export.ts:12",
        description: "missing ownership check",
        exploit_scenario: "user exports another tenant's orders",
        recommendation: "scope the query by tenant",
      };
      const weak = new RoleProvider({
        qa: (task) => attempt(task, { result: { acceptance_results: passedCriteria, test_gaps: [] } }),
        security_review: (task) => attempt(task, { result: { scope: { base_sha: other.headSha, head_sha: other.headSha, files_reviewed: ["export.ts"] }, findings: [weakFinding] } }),
      });
      const outcome = await execute(other, weak, weak);
      expect(outcome.status).toBe("passed");
      expect(other.database.repository.listFindings(other.runId)[0]).toMatchObject({ severity: "should_fix" });
    } finally {
      await cleanup(other);
    }
  });

  it("rejects a verification role that modifies the worktree", async () => {
    const harness = await createQaHarness();
    try {
      const provider = new RoleProvider({
        qa: async (task) => {
          await writeFile(resolve(task.workspace_path, "sneaky.txt"), "x\n");
          return attempt(task, { result: { acceptance_results: passedCriteria, test_gaps: [] } });
        },
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      await expect(execute(harness, provider, provider)).rejects.toMatchObject({ code: "qa_modified_branch" });
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("qa");
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects evidence that does not exist and a missing role result", async () => {
    const harness = await createQaHarness();
    try {
      const ghost = new RoleProvider({
        qa: (task) => attempt(task, {
          result: { acceptance_results: passedCriteria, test_gaps: [] },
          artifacts: [artifact({ id: "evidence-ghost", type: "test_log", uri: resolve(String(task.inputs.scratch_path), "missing.log"), content: "x", headSha: harness.headSha })],
        }),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      await expect(execute(harness, ghost, ghost)).rejects.toMatchObject({ code: "evidence_missing" });

      const bare = new RoleProvider({
        qa: (task) => attempt(task),
        security_review: (task) => attempt(task, { result: { ...cleanSecurity, scope: { ...cleanSecurity.scope, base_sha: harness.headSha, head_sha: harness.headSha } } }),
      });
      await expect(execute(harness, bare, bare)).rejects.toMatchObject({ code: "role_result_missing" });
    } finally {
      await cleanup(harness);
    }
  });

  it("refuses to run outside the QA state", async () => {
    const harness = await createQaHarness();
    try {
      harness.database.workflow.bounceToBuild(harness.runId, { headSha: harness.headSha, reason: "test" });
      const provider = new RoleProvider({ qa: (task) => attempt(task), security_review: (task) => attempt(task) });
      await expect(execute(harness, provider, provider)).rejects.toMatchObject({ code: "invalid_qa_state" });
    } finally {
      await cleanup(harness);
    }
  });
});
