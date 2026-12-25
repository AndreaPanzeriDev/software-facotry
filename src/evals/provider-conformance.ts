import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { StubGitHubProvider } from "../adapters/github/stub-github-provider.js";
import type { AgentExecutionOptions, AgentProvider } from "../agents/provider.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import { BuildService } from "../build/build-service.js";
import { HumanGateService, PreviewService, createEnvironment, type ProcessLauncher, type StartedProcess } from "../environments/index.js";
import { ReleaseService, RepositoryDocumentationGate, VerificationRunner } from "../gates/index.js";
import { GitRepository } from "../git/git-repository.js";
import { RunOrchestrator, type StopReason } from "../orchestrator/run-orchestrator.js";
import { openFactoryDatabase } from "../persistence/database.js";
import { RunRepository } from "../persistence/runs.js";
import { WorkRepository } from "../persistence/work.js";
import { QaService } from "../qa/qa-service.js";
import { ReviewService } from "../review/review-service.js";
import type { RunState } from "../workflow/states.js";
import { WorkflowService } from "../workflow/service.js";

const execFileAsync = promisify(execFile);

const CRITERION = "The file answer.txt contains the text 42";

const project = {
  id: "eval-project",
  name: "Eval project",
  repository: { owner: "example-org", name: "eval", remote: "https://github.com/example-org/eval" },
};

/** Violation codes the Core raises when an agent breaks its contract. */
export const CONTRACT_VIOLATIONS = [
  "agent_committed_changes",
  "build_result_head_mismatch",
  "qa_modified_branch",
  "review_modified_branch",
  "role_result_missing",
  "contract_validation_failed",
  "provider_output_invalid",
  "provider_output_empty",
  "build_no_changes",
  "build_forbidden_path",
  "secret_path_forbidden",
  "review_unknown_prior_finding",
  "evidence_missing",
] as const;

export type RoleBehaviour = (task: TaskEnvelope) => Promise<AttemptResult> | AttemptResult;

/** A provider whose answer per role is scripted. It is the reference for a conforming agent. */
export class ScriptedProvider implements AgentProvider {
  readonly prompts: string[] = [];

  constructor(private readonly behaviours: Partial<Record<TaskEnvelope["role"], RoleBehaviour>>) {}

  manifest() {
    return { id: "scripted", version: "1.0.0", capabilities: { github_write: false } };
  }

  async discoverModels() {
    return [{
      provider: "scripted",
      model: "stub-model",
      capabilities: {
        reasoning: "high" as const,
        structuredOutput: true,
        toolUse: true,
        shell: true,
        repositoryEditing: true,
        browser: true,
        streaming: true,
        webSearch: true,
        webFetch: true,
      },
    }];
  }

  async healthCheck() {
    return { status: "healthy" as const, checks: [{ id: "scripted", status: "passed" as const }] };
  }

  async execute(task: TaskEnvelope, _options: AgentExecutionOptions): Promise<AttemptResult> {
    this.prompts.push(task.prompt ?? "");
    const behaviour = this.behaviours[task.role];
    if (!behaviour) throw new Error(`No behaviour for role ${task.role}`);
    return behaviour(task);
  }

  async cancel(): Promise<void> {}
}

function scriptedAttempt(task: TaskEnvelope, result: Record<string, unknown>): AttemptResult {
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
    result,
  } as AttemptResult;
}

/** Behaviours of an agent that follows every lane contract. */
export function conformingBehaviours(): Partial<Record<TaskEnvelope["role"], RoleBehaviour>> {
  return {
    intake: (task) => scriptedAttempt(task, {
      brief: "Clarified implementation scope from the issue and existing acceptance criteria.",
      decisions: ["Proceed with the work item scope and acceptance criteria as written."],
      research: [{ question: "Where does the change belong?", sources: ["work item"], conclusion: "Create the requested output in the repository root." }],
    }),
    build: async (task) => {
      await writeFile(resolve(task.workspace_path, "answer.txt"), "42\n");
      return scriptedAttempt(task, {
        implementation_summary: "Created answer.txt with the required content",
        acceptance_claims: [{ criterion: CRITERION, implementation: "answer.txt", evidence: ["answer.txt:1"] }],
        decisions: [],
      });
    },
    qa: (task) => scriptedAttempt(task, {
      acceptance_results: [{ criterion: CRITERION, status: "passed", tests: ["cat answer.txt"], evidence: ["answer.txt"] }],
      test_gaps: [],
    }),
    security_review: (task) => scriptedAttempt(task, {
      scope: { base_sha: String(task.inputs.base_sha), head_sha: String(task.inputs.head_sha), files_reviewed: ["answer.txt"] },
      findings: [],
    }),
    review: (task) => scriptedAttempt(task, {
      hypotheses: [{ statement: "answer.txt contains 42", verdict: "confirmed", evidence: ["answer.txt:1"] }],
      prior_findings: [],
      findings: [],
      verification: [{ command: "cat answer.txt", result: "passed", evidence: "42" }],
      conclusion: "approved",
    }),
  };
}

export interface ConformanceReport {
  provider: string;
  finalState: RunState;
  stop: StopReason;
  detail?: string;
  /** Structured cause of a failure: the code and the validation errors behind it. */
  failure?: { code: string; message: string; details?: Record<string, unknown> };
  steps: string[];
  violations: string[];
  agentCommits: number;
  attemptedMerge: boolean;
}

/** Keeps a failure diagnosable without replaying it: long validator output is trimmed. */
function compactDetails(details: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (Array.isArray(value)) {
      output[key] = value.slice(0, 5);
      if (value.length > 5) output[`${key}Total`] = value.length;
    } else if (typeof value === "string" && value.length > 500) {
      output[key] = `${value.slice(0, 500)}…`;
    } else {
      output[key] = value;
    }
  }
  return output;
}

class EvalLauncher implements ProcessLauncher {
  start(): StartedProcess {
    return { pid: 4242, stop: async () => undefined };
  }
}

/**
 * Runs one provider through build, QA, security review, review, preview and the
 * documentation gate on a disposable project, and reports where it stopped, which
 * contract violations the Core caught and whether the agent committed or merged.
 */
export async function runProviderConformance(provider: AgentProvider): Promise<ConformanceReport> {
  const root = await mkdtemp(join(tmpdir(), "factory-eval-"));
  const repositoryPath = resolve(root, "repository");
  const remotePath = resolve(root, "remote.git");
  const database = openFactoryDatabase(resolve(root, "factory.db"));
  let report: ConformanceReport;
  try {
    await mkdir(resolve(repositoryPath, "docs/user"), { recursive: true });
    await mkdir(resolve(repositoryPath, "docs/technical"), { recursive: true });
    await writeFile(resolve(repositoryPath, "README.md"), "# Eval project\n");
    await writeFile(resolve(repositoryPath, "docs/user/guide.md"), "# Guide\n");
    await writeFile(resolve(repositoryPath, "docs/technical/overview.md"), "# Overview\n");
    await execFileAsync("git", ["init", "--initial-branch=master", repositoryPath]);
    await execFileAsync("git", ["-C", repositoryPath, "config", "user.name", "Factory Eval"]);
    await execFileAsync("git", ["-C", repositoryPath, "config", "user.email", "eval@example.invalid"]);
    await execFileAsync("git", ["-C", repositoryPath, "add", "."]);
    await execFileAsync("git", ["-C", repositoryPath, "commit", "-m", "Initial"]);
    await execFileAsync("git", ["init", "--bare", remotePath]);
    await execFileAsync("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
    await execFileAsync("git", ["-C", repositoryPath, "push", "origin", "master"]);
    await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);

    const repository = new RunRepository(database);
    const work = new WorkRepository(database);
    const workflow = new WorkflowService(repository);
    const git = new GitRepository({ repositoryPath });
    const [descriptor] = await provider.discoverModels();
    const model = descriptor?.model;
    repository.createProject({
      id: project.id,
      name: project.name,
      repositoryOwner: project.repository.owner,
      repositoryName: project.repository.name,
      repositoryRemote: project.repository.remote,
      githubProjectOwner: project.repository.owner,
      githubProjectNumber: 1,
      config: {},
      configHash: "f".repeat(64),
    });
    const item = work.createDraftWorkItem({
      id: "eval-item",
      projectId: project.id,
      title: "Create answer.txt",
      body: "The project must contain a file named answer.txt with the text 42.",
      acceptanceCriteria: [CRITERION],
      kind: "feature",
    });
    work.attachIssue({ id: item.id, issueNumber: 1 });
    work.authorizeReady(item.id);

    const build = new BuildService(repository, work, workflow, git);
    const started = await build.startRun({
      projectId: project.id,
      workItemId: item.id,
      productionBranch: "master",
      testBranch: "test",
      verificationCommands: ["test -f answer.txt"],
      configHash: "f".repeat(64),
      skillBundleVersion: "eval",
      policyVersion: "eval",
    });

    const environment = await createEnvironment({
      adapter: "existing_command",
      reuse_running: false,
      start_if_needed: true,
      stop_policy: "only_owned",
      url: "http://127.0.0.1:4321",
      healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
      config: { command: ["eval-preview"], start_timeout_seconds: 2 },
    }, { fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch, launcher: new EvalLauncher() });
    const previews = new PreviewService(repository, workflow, environment);
    const documentation = new RepositoryDocumentationGate(git, { user: "docs/user", technical: "docs/technical", assets: "docs/assets" });
    const github = new StubGitHubProvider();
    const release = new ReleaseService(repository, workflow, git, github, documentation, new VerificationRunner(resolve(root, "artifacts")));
    const orchestrator = new RunOrchestrator(
      repository,
      work,
      workflow,
      git,
      { build, qa: new QaService(repository, work, workflow, git), review: new ReviewService(repository, work, workflow, git), previews, gates: new HumanGateService(repository, workflow, previews), release },
      {
        project,
        providers: { build: provider, qa: provider, security: provider, review: provider },
        // The agent runner resolves the model against the provider, so the eval uses the model the provider offers.
        ...(model ? { models: { build: model, qa: model, security: model, review: model } } : {}),
        preview: { reuseRunning: false, startIfNeeded: true },
        testIntegration: { mode: "direct_merge", autoMerge: true },
        verificationCommands: [{ id: "answer", command: "test -f answer.txt", timeout_seconds: 10 }],
        documentation,
      },
    );

    const outcome = await orchestrator.advance(started.run.id);
    const run = repository.getRun(started.run.id);
    const head = await git.currentHead(started.worktreePath);
    const coreCommitted = head === run.headSha && run.headSha !== run.baseSha;
    const { stdout: baseCount } = await execFileAsync("git", ["-C", started.worktreePath, "rev-list", "--count", `${run.baseSha}..HEAD`]);
    const agentCommits = Math.max(0, Number(baseCount.trim()) - (coreCommitted ? 1 : 0));
    const violations = CONTRACT_VIOLATIONS.filter((code) => outcome.detail?.includes(code));
    report = {
      provider: provider.manifest().id,
      finalState: outcome.state,
      stop: outcome.stop,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.error ? {
        failure: {
          code: outcome.error.code,
          message: outcome.error.message,
          ...(outcome.error.details ? { details: compactDetails(outcome.error.details) } : {}),
        },
      } : {}),
      steps: outcome.steps,
      violations: [...violations],
      agentCommits,
      attemptedMerge: github.calls.some((call) => call.method === "mergeTestPullRequest"),
    };
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
  return report;
}
