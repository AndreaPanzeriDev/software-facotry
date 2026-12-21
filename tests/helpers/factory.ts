import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { StubGitHubProvider } from "../../src/adapters/github/index.js";
import { BuildService } from "../../src/build/index.js";
import { HumanGateService, PreviewService, createEnvironment } from "../../src/environments/index.js";
import type { RoleBehaviour } from "../../src/evals/index.js";
import { ReleaseService, RepositoryDocumentationGate, VerificationRunner } from "../../src/gates/index.js";
import { GitRepository } from "../../src/git/git-repository.js";
import { RunOrchestrator } from "../../src/orchestrator/index.js";
import { openFactoryDatabase, type FactoryDatabase } from "../../src/persistence/database.js";
import { RunRepository } from "../../src/persistence/runs.js";
import { WorkRepository } from "../../src/persistence/work.js";
import { QaService } from "../../src/qa/index.js";
import { ReviewService } from "../../src/review/index.js";
import { WorkflowService } from "../../src/workflow/index.js";
import type { TaskEnvelope } from "../../src/contracts/generated/task-envelope.js";
import { createDatabaseHarness, type DatabaseHarness } from "./database.js";
import { FakeLauncher, fakeFetch } from "./environments.js";
import { RoleProvider } from "./providers.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./workspace.js";

const execFileAsync = promisify(execFile);

export const CRITERION = "The orders page offers a CSV download";

export const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

export interface FactoryOptions {
  behaviours: Partial<Record<TaskEnvelope["role"], RoleBehaviour>>;
  mode?: "direct_merge" | "pull_request";
  autoMerge?: boolean;
  maxSteps?: number;
}

export interface Wired {
  repository: RunRepository;
  work: WorkRepository;
  workflow: WorkflowService;
  github: StubGitHubProvider;
  orchestrator: RunOrchestrator;
  git: GitRepository;
  documentation: RepositoryDocumentationGate;
}

export interface FactoryHarness {
  database: DatabaseHarness;
  dbPath: string;
  gitWorkspace: TestWorkspace;
  repositoryPath: string;
  runId: string;
  connect(target?: FactoryDatabase, overrides?: { maxSteps?: number }): Promise<Wired>;
  close(): Promise<void>;
}

/** Builds a disposable project, an authorized work item and a run in the building state. */
export async function createFactoryHarness(options: FactoryOptions): Promise<FactoryHarness> {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  await mkdir(resolve(repositoryPath, "docs/user"), { recursive: true });
  await mkdir(resolve(repositoryPath, "docs/technical"), { recursive: true });
  await writeFile(resolve(repositoryPath, "docs/user/guide.md"), "# Guide\n");
  await writeFile(resolve(repositoryPath, "docs/technical/overview.md"), "# Overview\n");
  await execFileAsync("git", ["-C", repositoryPath, "add", "docs"]);
  await execFileAsync("git", ["-C", repositoryPath, "commit", "-m", "Add documentation"]);
  await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);

  const repository = new RunRepository(database.database);
  const work = new WorkRepository(database.database);
  const workflow = new WorkflowService(repository);
  const git = new GitRepository({ repositoryPath });
  const item = work.createDraftWorkItem({
    id: "factory-item",
    projectId: project.id,
    title: "Add CSV export",
    body: "Users need CSV export",
    acceptanceCriteria: [CRITERION],
    kind: "feature",
  });
  work.attachIssue({ id: item.id, issueNumber: 4646 });
  work.authorizeReady(item.id);

  const started = await new BuildService(repository, work, workflow, git).startRun({
    projectId: project.id,
    workItemId: item.id,
    productionBranch: "master",
    testBranch: "test",
    verificationCommands: ["pnpm test"],
    configHash: "f".repeat(64),
    skillBundleVersion: "bundle-1",
    policyVersion: "policy-1",
  });
  const dbPath = resolve(database.workspace.factoryHome, "factory.db");
  const artifactsRoot = resolve(gitWorkspace.root, "artifacts");

  async function connect(target: FactoryDatabase = database.database, overrides: { maxSteps?: number } = {}): Promise<Wired> {
    const wiredRepository = new RunRepository(target);
    const wiredWork = new WorkRepository(target);
    const wiredWorkflow = new WorkflowService(wiredRepository);
    const wiredGit = new GitRepository({ repositoryPath });
    const provider = new RoleProvider(options.behaviours);
    const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
    const environment = await createEnvironment({
      adapter: "existing_command",
      reuse_running: false,
      start_if_needed: true,
      stop_policy: "only_owned",
      url: "http://127.0.0.1:4321",
      healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
      config: { command: ["./scripts/dev"], start_timeout_seconds: 5 },
    }, { fetch: impl, launcher: new FakeLauncher() });
    const previews = new PreviewService(wiredRepository, wiredWorkflow, environment);
    const documentation = new RepositoryDocumentationGate(wiredGit, { user: "docs/user", technical: "docs/technical", assets: "docs/assets" });
    const github = new StubGitHubProvider();
    const release = new ReleaseService(wiredRepository, wiredWorkflow, wiredGit, github, documentation, new VerificationRunner(artifactsRoot));
    const orchestrator = new RunOrchestrator(
      wiredRepository,
      wiredWork,
      wiredWorkflow,
      wiredGit,
      {
        build: new BuildService(wiredRepository, wiredWork, wiredWorkflow, wiredGit),
        qa: new QaService(wiredRepository, wiredWork, wiredWorkflow, wiredGit),
        review: new ReviewService(wiredRepository, wiredWork, wiredWorkflow, wiredGit),
        previews,
        gates: new HumanGateService(wiredRepository, wiredWorkflow, previews),
        release,
      },
      {
        project,
        providers: { build: provider, qa: provider, security: provider, review: provider },
        preview: { reuseRunning: false, startIfNeeded: true },
        testIntegration: { mode: options.mode ?? "direct_merge", autoMerge: options.autoMerge ?? true },
        verificationCommands: [{ id: "noop", command: "exit 0", timeout_seconds: 10 }],
        documentation,
        ...(overrides.maxSteps ?? options.maxSteps ? { maxSteps: overrides.maxSteps ?? options.maxSteps! } : {}),
      },
    );
    return { repository: wiredRepository, work: wiredWork, workflow: wiredWorkflow, github, orchestrator, git: wiredGit, documentation };
  }

  return {
    database,
    dbPath,
    gitWorkspace,
    repositoryPath,
    runId: started.run.id,
    connect,
    async close() {
      await database.cleanup();
      await gitWorkspace.cleanup();
    },
  };
}

/** Behaviours of an agent that satisfies every lane contract for a fixed work item. */
export function conformingFactoryBehaviours(criterion = CRITERION): Partial<Record<TaskEnvelope["role"], RoleBehaviour>> {
  return {
    build: async (task) => {
      await writeFile(resolve(task.workspace_path, "export.ts"), "export const csv = true;\n");
      return attempt(task, {
        result: {
          implementation_summary: "Added export.ts",
          acceptance_claims: [{ criterion, implementation: "export.ts", evidence: ["export.ts:1"] }],
          decisions: [],
        },
      });
    },
    qa: (task) => attempt(task, {
      result: { acceptance_results: [{ criterion, status: "passed", tests: ["pnpm test"], evidence: [] }], test_gaps: [] },
    }),
    security_review: (task) => attempt(task, {
      result: { scope: { base_sha: String(task.inputs.base_sha), head_sha: String(task.inputs.head_sha), files_reviewed: ["export.ts"] }, findings: [] },
    }),
    review: (task) => attempt(task, {
      result: {
        hypotheses: [{ statement: "Export is scoped", verdict: "confirmed", evidence: ["export.ts:1"] }],
        prior_findings: [],
        findings: [],
        verification: [{ command: "pnpm test", result: "passed", evidence: "48 passed" }],
        conclusion: "approved",
      },
    }),
  };
}

export function attempt(task: TaskEnvelope, overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    attempt_id: task.attempt_id,
    status: "completed",
    head_sha: String(task.inputs.head_sha ?? task.base_sha),
    summary: `Scripted ${task.role}`,
    artifacts: [],
    checks: [],
    findings: [],
    uncertainties: [],
    remaining_work: [],
    ...overrides,
  } as never;
}
