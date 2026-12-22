import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { DocumentationService } from "../src/documentation/index.js";
import { DocumentationReviewGate } from "../src/gates/documentation-review-gate.js";
import { StubDocumentationVerifier } from "../src/gates/documentation.js";
import type { TaskEnvelope } from "../src/contracts/generated/task-envelope.js";
import { GitRepository } from "../src/git/git-repository.js";
import { WorkRepository } from "../src/persistence/work.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { FEATURE, PATHS, approvedReview, technicalBehaviour, userBehaviour, type DocRoleBehaviour } from "./helpers/documentation.js";
import { RoleProvider, attempt } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

async function git(cwd: string, args: string[]): Promise<{ stdout: string }> {
  return execFileAsync("git", args, { cwd });
}

async function createDocumentationHarness(options: { maxRounds?: number } = {}) {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  const git = new GitRepository({ repositoryPath });
  const work = new WorkRepository(database.database);
  const item = work.createDraftWorkItem({
    id: "docs-item",
    projectId: "project-1",
    title: "Add CSV export",
    body: "Users need CSV export",
    acceptanceCriteria: ["The orders page offers a CSV download"],
    kind: "feature",
  });
  work.attachIssue({ id: item.id, issueNumber: 4747 });
  const worktree = await git.createWorktree({
    worktreePath: git.worktreePathFor("run-docs"),
    branch: "factory/run-docs",
    baseBranch: "master",
  });
  const run = database.repository.createRun({
    id: "run-docs",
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
  database.workflow.dispatch("QA_PASSED", run.id, { headSha: worktree.baseSha });
  database.workflow.dispatch("REVIEW_PASSED", run.id, { headSha: worktree.baseSha });
  database.workflow.dispatch("PREVIEW_READY", run.id, { headSha: worktree.baseSha });
  const service = new DocumentationService(database.repository, work, database.workflow, git, PATHS, options);
  return { database, gitWorkspace, git, work, service, runId: run.id, headSha: worktree.baseSha, worktreePath: worktree.path };
}

async function cleanup(harness: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await harness.database.cleanup();
  await harness.gitWorkspace.cleanup();
}

function execute(
  harness: Awaited<ReturnType<typeof createDocumentationHarness>>,
  user: DocRoleBehaviour,
  technical: DocRoleBehaviour,
  review: DocRoleBehaviour = approvedReview,
) {
  const provider = new RoleProvider({ docs_user: user, docs_technical: technical, docs_review: review });
  return harness.service.executeDocumentation({
    runId: harness.runId,
    project,
    previewUrl: "http://127.0.0.1:4321",
    providers: { user: provider, technical: provider, review: provider },
  });
}

describe("DocumentationService", () => {
  it("writes both manuals, commits them, records screenshots and reaches local approval", async () => {
    const harness = await createDocumentationHarness();
    try {
      const result = await execute(harness, userBehaviour(), technicalBehaviour());
      expect(result.status).toBe("approved");
      expect(result.headSha).not.toBe(harness.headSha);
      expect(result.coverage).toMatchObject({ required: [FEATURE], covered: [FEATURE], missing: [] });
      expect(harness.database.workflow.getRun(harness.runId)).toMatchObject({ state: "local_approval", headSha: result.headSha });
      expect(harness.database.database.prepare("SELECT type, privacy, head_sha FROM evidence").get())
        .toMatchObject({ type: "screenshot", privacy: "review_required", head_sha: result.headSha });
      const { stdout: subject } = await git(harness.worktreePath, ["log", "-1", "--pretty=%s"]);
      expect(subject).toContain("docs:");
      const { stdout: remote } = await git(harness.gitWorkspace.root, ["--git-dir", `${harness.gitWorkspace.root}/remote.git`, "rev-parse", "refs/heads/factory/run-docs"]);
      expect(remote.trim()).toBe(result.headSha);

      const reviewEvidence = harness.database.repository.getEvidence(`evidence-docs-review-${harness.runId}-${result.headSha.slice(0, 12)}`);
      expect(reviewEvidence).toMatchObject({ type: "report", headSha: result.headSha, metadata: { verdict: "approved" } });
      const gate = new DocumentationReviewGate(
        harness.database.repository,
        new StubDocumentationVerifier({ user: false, technical: false, visualEvidence: "missing" }),
      );
      expect(await gate.assess(harness.runId, result.headSha)).toEqual({ user: true, technical: true, visualEvidence: "present" });
      expect(await gate.assess(harness.runId, harness.headSha)).toEqual({ user: false, technical: false, visualEvidence: "missing" });
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects a role that writes outside the documentation paths and leaves a clean worktree", async () => {
    const harness = await createDocumentationHarness();
    try {
      const user: DocRoleBehaviour = async (task) => {
        await mkdir(resolve(task.workspace_path, "src"), { recursive: true });
        await writeFile(resolve(task.workspace_path, "src/sneaky.ts"), "x\n");
        return userBehaviour()(task);
      };
      await expect(execute(harness, user, technicalBehaviour())).rejects.toMatchObject({ code: "docs_unexpected_path" });
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("documentation");
      expect(await harness.git.changedPaths(harness.worktreePath)).toEqual([]);
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects a screenshot that is not a real image", async () => {
    const harness = await createDocumentationHarness();
    try {
      await expect(execute(harness, userBehaviour({ screenshot: "invalid" }), technicalBehaviour()))
        .rejects.toMatchObject({ code: "screenshot_invalid" });
    } finally {
      await cleanup(harness);
    }
  });

  it("does not approve when a documented feature has no technical mapping", async () => {
    const harness = await createDocumentationHarness({ maxRounds: 1 });
    try {
      const result = await execute(harness, userBehaviour(), technicalBehaviour("other-feature"));
      expect(result.status).toBe("changes_requested");
      expect(result.coverage.missing).toContain(FEATURE);
      expect(result.reasons.join(" ")).toContain("features without both documents");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("documentation");
    } finally {
      await cleanup(harness);
    }
  });

  it("does not approve on an unverified review verdict", async () => {
    const harness = await createDocumentationHarness({ maxRounds: 1 });
    try {
      const review: DocRoleBehaviour = (task: TaskEnvelope) => attempt(task, { result: { documents_reviewed: [], findings: [], verdict: "unverified" } });
      const result = await execute(harness, userBehaviour(), technicalBehaviour(), review);
      expect(result.status).toBe("unverified");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("documentation");
    } finally {
      await cleanup(harness);
    }
  });

  it("refuses to document a dirty worktree or a run outside the documentation state", async () => {
    const harness = await createDocumentationHarness();
    try {
      await writeFile(resolve(harness.worktreePath, "leftover.txt"), "x\n");
      await expect(execute(harness, userBehaviour(), technicalBehaviour())).rejects.toMatchObject({ code: "docs_uncommitted_changes" });
      // A worktree that was already dirty belongs to someone else: the Core never cleans it.
      expect(await harness.git.changedPaths(harness.worktreePath)).toEqual(["leftover.txt"]);
      harness.database.workflow.pause(harness.runId, "test");
      await expect(execute(harness, userBehaviour(), technicalBehaviour())).rejects.toMatchObject({ code: "invalid_documentation_state" });
    } finally {
      await cleanup(harness);
    }
  });

  it("carries a ready preview across a documentation-only commit", async () => {
    const harness = await createDocumentationHarness();
    try {
      harness.database.repository.recordEvidence({
        id: `evidence-preview-${harness.runId}-${harness.headSha.slice(0, 12)}`,
        runId: harness.runId,
        type: "report",
        uri: "http://127.0.0.1:4321",
        sha256: "b".repeat(64),
        headSha: harness.headSha,
        mediaType: "text/uri-list",
        privacy: "local",
        metadata: {},
      });
      const result = await execute(harness, userBehaviour(), technicalBehaviour());
      expect(result.status).toBe("approved");
      const carriedId = `evidence-preview-${harness.runId}-${result.headSha.slice(0, 12)}`;
      expect(harness.database.repository.hasEvidence(carriedId)).toBe(true);
      const row = harness.database.database.prepare("SELECT head_sha, metadata_json FROM evidence WHERE id = ?").get(carriedId) as { head_sha: string; metadata_json: string };
      expect(row.head_sha).toBe(result.headSha);
      expect(JSON.parse(row.metadata_json)).toMatchObject({
        carriedFromHeadSha: harness.headSha,
        reason: "documentation-only commit",
        status: "ready",
      });
    } finally {
      await cleanup(harness);
    }
  });

  it("does not invent preview readiness when no preview was confirmed", async () => {
    const harness = await createDocumentationHarness();
    try {
      const result = await execute(harness, userBehaviour(), technicalBehaviour());
      expect(result.status).toBe("approved");
      expect(harness.database.repository.hasEvidence(`evidence-preview-${harness.runId}-${result.headSha.slice(0, 12)}`)).toBe(false);
    } finally {
      await cleanup(harness);
    }
  });

  it("gives the technical role the exact contract of the feature map", async () => {
    const harness = await createDocumentationHarness();
    try {
      let prompt = "";
      const technical: DocRoleBehaviour = async (task) => {
        prompt = task.prompt ?? "";
        return technicalBehaviour()(task);
      };
      await execute(harness, userBehaviour(), technical);
      expect(prompt).toContain(`The file ${PATHS.featureMap} must be one JSON object with this exact shape`);
      expect(prompt).toContain('"version": 1');
      expect(prompt).toContain("never `schema_version`");
      expect(prompt).toContain('"user_doc"');
    } finally {
      await cleanup(harness);
    }
  });

  it("reports an invalid feature map with its validation errors and stays retryable", async () => {
    const harness = await createDocumentationHarness();
    try {
      const invalid: DocRoleBehaviour = async (task) => {
        await mkdir(resolve(task.workspace_path, ".factory"), { recursive: true });
        await writeFile(resolve(task.workspace_path, PATHS.featureMap), JSON.stringify({
          schema_version: 1,
          features: [{ feature_id: FEATURE, user_documents: [], technical_documents: [] }],
        }));
        return technicalBehaviour(FEATURE, false)(task);
      };
      const failure = execute(harness, userBehaviour(), invalid);
      await expect(failure).rejects.toMatchObject({
        code: "docs_feature_map_invalid",
        details: { schema: "feature-map.schema.json" },
      });
      // The failed round is discarded, so the next attempt starts from a clean worktree.
      expect(await harness.git.changedPaths(harness.worktreePath)).toEqual([]);
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("documentation");

      const retry = await execute(harness, userBehaviour(), technicalBehaviour());
      expect(retry.status).toBe("approved");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("local_approval");
    } finally {
      await cleanup(harness);
    }
  });
});
