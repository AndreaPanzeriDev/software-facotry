import { randomUUID } from "node:crypto";
import { AgentRunner } from "../agents/runner.js";
import { StubProvider } from "../agents/stub-provider.js";
import { ManualEnvironment } from "../environments/manual-environment.js";
import { PreviewService } from "../environments/preview-service.js";
import { HumanGateService } from "../environments/human-gate-service.js";
import { GitRepository } from "../git/git-repository.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { RunRecord } from "../persistence/runs.js";
import type { CliContext } from "./runtime.js";
import { loadConfig, projectRoot } from "./runtime.js";

export interface RunCommandOptions {
  issue: number;
  title?: string;
  body?: string;
  accept?: string[];
  previewReady?: boolean;
}

export async function executeRun(context: CliContext, options: RunCommandOptions): Promise<RunRecord> {
  const { runtime, repository, workflow } = context;
  const loaded = await loadConfig(runtime);
  const config = loaded.config;
  const projectId = config.project.id;
  if (!repository.getProject(projectId)) {
    repository.createProject({
      id: projectId,
      name: config.project.name,
      repositoryOwner: config.project.repository.owner,
      repositoryName: config.project.repository.name,
      repositoryRemote: config.project.repository.remote,
      githubProjectOwner: config.project.github_project.owner,
      githubProjectNumber: config.project.github_project.number,
      config,
      configHash: loaded.configHash,
    });
  }
  const workItemId = `issue-${options.issue}`;
  if (!repository.getWorkItemByIssue(projectId, options.issue)) {
    repository.createWorkItem({
      id: workItemId,
      projectId,
      githubIssueNumber: options.issue,
      title: options.title ?? `Issue #${options.issue}`,
      body: options.body ?? "",
      acceptanceCriteria: options.accept ?? [],
    });
  }
  let run = repository.getActiveRun(workItemId);
  if (!run) {
    const baseSha = await new GitRepository({ repositoryPath: projectRoot(runtime) }).currentHead(projectRoot(runtime));
    run = repository.createRun({
      id: `run-${options.issue}-${randomUUID()}`,
      workItemId,
      projectId,
      baseBranch: config.branches.production,
      testBranch: config.branches.test,
      baseSha,
      skillBundleVersion: "m1-stub",
      policyVersion: "m1-policy",
      configHash: loaded.configHash,
    });
  }

  const runner = new AgentRunner(repository);
  const provider = new StubProvider({ scenarios: { build: { headSha: run.headSha ?? run.baseSha } } });
  if (run.state === "preflight") {
    workflow.dispatch("PREFLIGHT_PASSED", run.id);
    run = workflow.getRun(run.id);
  }
  for (const role of ["build", "qa", "review"] as const) {
    const expectedState = role === "build" ? "building" : role;
    if (run.state !== expectedState) continue;
    const result = await runner.execute({
      provider,
      task: makeTask(run, role),
      skillVersions: { [role]: "m1-stub" },
    });
    run = workflow.dispatch(
      role === "build" ? "BUILD_COMPLETED" : role === "qa" ? "QA_PASSED" : "REVIEW_PASSED",
      run.id,
      { headSha: result.head_sha },
    );
  }

  if (run.state === "preview") {
    const environment = new ManualEnvironment({
      url: config.preview.url,
      healthcheck: config.preview.healthcheck,
      ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
    });
    const previews = new PreviewService(repository, workflow, environment);
    await previews.prepare({
      runId: run.id,
      headSha: run.headSha!,
      worktreePath: projectRoot(runtime),
      reuseRunning: config.preview.reuse_running,
      startIfNeeded: config.preview.start_if_needed,
    });
    if (options.previewReady) {
      await previews.confirmReady(run.id, run.headSha!);
      run = workflow.dispatch("DOCS_REVIEW_PASSED", run.id, { headSha: run.headSha! });
    }
  }
  return run;
}

export async function approveLocal(context: CliContext, runId: string, actorId: string): Promise<RunRecord> {
  const { repository, workflow, runtime } = context;
  const config = (await loadConfig(runtime)).config;
  const run = repository.getRun(runId);
  const environment = new ManualEnvironment({
    url: config.preview.url,
    healthcheck: config.preview.healthcheck,
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
  const previews = new PreviewService(repository, workflow, environment);
  const gates = new HumanGateService(repository, workflow, previews);
  return gates.approveLocal({
    runId,
    headSha: run.headSha!,
    approvalId: `approval-${randomUUID()}`,
    actorId,
  });
}

function makeTask(run: RunRecord, role: "build" | "qa" | "review"): TaskEnvelope {
  const workItem = run.workItemId;
  return {
    schema_version: 1,
    task_id: `task-${role}-${randomUUID()}`,
    run_id: run.id,
    attempt_id: `attempt-${role}-${randomUUID()}`,
    role,
    project: {
      id: run.projectId,
      name: run.projectId,
      repository: { owner: "stub", name: "stub", remote: "https://github.com/stub/stub" },
    },
    work_item: {
      id: workItem,
      github_issue_number: null,
      title: workItem,
      body: "M1 stub task",
      acceptance_criteria: [],
    },
    base_sha: run.baseSha,
    workspace_path: process.cwd(),
    allowed_tools: ["read", "write", "shell"],
    context_policy: {
      allow_source: true,
      allow_diff: true,
      allow_builder_summary: role !== "build",
      allow_external_docs: true,
      allowed_paths: ["."],
    },
    constraints: {},
    inputs: {},
    budget: { max_seconds: 30 },
  };
}
