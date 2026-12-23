import { resolve } from "node:path";
import { openFactoryDatabase, type FactoryDatabase } from "../../src/persistence/database.js";
import { RunRepository } from "../../src/persistence/runs.js";
import { WorkflowService } from "../../src/workflow/service.js";
import { createTestWorkspace, type TestWorkspace } from "./workspace.js";

export const baseSha = "c".repeat(40);
export const headSha = "a".repeat(40);
export const testMergeSha = "e".repeat(40);
export const masterMergeSha = "d".repeat(40);

export interface DatabaseHarness {
  workspace: TestWorkspace;
  database: FactoryDatabase;
  repository: RunRepository;
  workflow: WorkflowService;
  cleanup(): Promise<void>;
}

export async function createDatabaseHarness(): Promise<DatabaseHarness> {
  const workspace = await createTestWorkspace();
  const database = openFactoryDatabase(resolve(workspace.factoryHome, "factory.db"));
  const repository = new RunRepository(database);
  const workflow = new WorkflowService(repository);
  repository.createProject({
    id: "project-1",
    name: "Portal",
    repositoryOwner: "example-org",
    repositoryName: "portal",
    repositoryRemote: "https://github.com/example-org/portal",
    githubProjectOwner: "example-org",
    githubProjectNumber: 1,
    config: {},
    configHash: "f".repeat(64),
  });
  repository.createWorkItem({
    id: "work-1",
    projectId: "project-1",
    githubIssueNumber: 42,
    title: "Example",
    body: "Example issue",
    acceptanceCriteria: ["It works"],
  });
  repository.createRun({
    id: "run-1",
    workItemId: "work-1",
    projectId: "project-1",
    baseBranch: "master",
    testBranch: "test",
    baseSha,
    skillBundleVersion: "skills-1",
    policyVersion: "policy-1",
    configHash: "f".repeat(64),
  });
  return {
    workspace,
    database,
    repository,
    workflow,
    cleanup: async () => {
      database.close();
      await workspace.cleanup();
    },
  };
}

export function advanceToPreview(workflow: WorkflowService): void {
  workflow.dispatch("PREFLIGHT_PASSED", "run-1");
  workflow.dispatch("BUILD_COMPLETED", "run-1", { headSha });
  workflow.dispatch("QA_PASSED", "run-1", { headSha });
  workflow.dispatch("REVIEW_PASSED", "run-1", { headSha });
}

export function advanceToLocalApproval(workflow: WorkflowService): void {
  workflow.dispatch("PREFLIGHT_PASSED", "run-1");
  workflow.dispatch("BUILD_COMPLETED", "run-1", { headSha });
  workflow.dispatch("QA_PASSED", "run-1", { headSha });
  workflow.dispatch("REVIEW_PASSED", "run-1", { headSha });
  workflow.dispatch("PREVIEW_READY", "run-1", { headSha });
  workflow.dispatch("DOCS_REVIEW_PASSED", "run-1", { headSha });
}

export function advanceToAwaitingMasterMerge(workflow: WorkflowService): void {
  advanceToLocalApproval(workflow);
  workflow.dispatch("LOCAL_APPROVED", "run-1", {
    approvalId: "approval-local",
    actorId: "user-1",
    actorType: "user",
    headSha,
  });
  workflow.dispatch("TEST_INTEGRATED", "run-1", { testMergeSha, verifiedRemote: true });
  workflow.dispatch("TEST_PASSED", "run-1", { verificationPassed: true });
  workflow.dispatch("MASTER_PR_READY", "run-1", { prNumber: 7, prUrl: "https://github.com/example-org/portal/pull/7" });
}
