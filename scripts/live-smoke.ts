import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { GhGitHubProvider, githubReadiness } from "../src/adapters/github/index.js";
import { OpenCodeProvider } from "../src/agents/opencode-provider.js";
import { AgentRunner } from "../src/agents/runner.js";
import { FactoryError } from "../src/errors/factory-error.js";
import { openFactoryDatabase } from "../src/persistence/database.js";
import { RunRepository } from "../src/persistence/runs.js";
import { createTestRepository, createTestWorkspace } from "../tests/helpers/workspace.js";
import { taskFor } from "../tests/helpers/agents.js";

const execFileAsync = promisify(execFile);

function failure(error: unknown) {
  const known = error instanceof FactoryError;
  return {
    status: "failed" as const,
    code: known ? error.code : "live_smoke_failed",
    message: error instanceof Error ? error.message : String(error),
    retryable: known ? error.retryable : false,
    ...(known && error.details ? { details: error.details } : {}),
  };
}

export async function runLiveProviderSmoke() {
  if (process.env.FACTORY_TEST_LIVE_PROVIDER !== "1") {
    return { status: "skipped", reason: "FACTORY_TEST_LIVE_PROVIDER is not set" } as const;
  }
  const workspace = await createTestWorkspace();
  const database = openFactoryDatabase(resolve(workspace.factoryHome, "factory.db"));
  try {
    const repository = new RunRepository(database);
    const repositoryPath = await createTestRepository(workspace);
    const { stdout: baseSha } = await execFileAsync("git", ["-C", repositoryPath, "rev-parse", "HEAD"]);
    repository.createProject({
      id: "project-1", name: "Smoke", repositoryOwner: "example-org", repositoryName: "smoke",
      repositoryRemote: "https://github.com/example-org/smoke", githubProjectOwner: "example-org",
      githubProjectNumber: 1, config: {}, configHash: "f".repeat(64),
    });
    repository.createWorkItem({ id: "work-1", projectId: "project-1", githubIssueNumber: 1, title: "Smoke", body: "Smoke", acceptanceCriteria: ["Return valid JSON"] });
    repository.createRun({
      id: "run-1", workItemId: "work-1", projectId: "project-1", baseBranch: "master", testBranch: "test",
      baseSha: baseSha.trim(), skillBundleVersion: "m1", policyVersion: "m1", configHash: "f".repeat(64),
    });
    const result = await new AgentRunner(repository).execute({
      provider: new OpenCodeProvider({ model: process.env.FACTORY_TEST_MODEL ?? "kimi-k3.1-pro" }),
      task: taskFor("build", { attempt_id: "live-attempt-1", base_sha: baseSha.trim(), workspace_path: repositoryPath, budget: { max_seconds: 300 } }),
      model: process.env.FACTORY_TEST_MODEL ?? "kimi-k3.1-pro",
      skillVersions: { build: "m1-stub" },
    });
    return { status: "passed", result } as const;
  } catch (error) {
    return failure(error);
  } finally {
    database.close();
    await workspace.cleanup();
  }
}

export async function githubSmokeReadiness() {
  if (process.env.FACTORY_TEST_LIVE_GITHUB !== "1" || !process.env.FACTORY_TEST_REPOSITORY) {
    return { status: "skipped", reason: "FACTORY_TEST_LIVE_GITHUB or FACTORY_TEST_REPOSITORY is not set" } as const;
  }
  try {
    await execFileAsync("gh", ["--version"]);
    return { status: "ready", repository: process.env.FACTORY_TEST_REPOSITORY } as const;
  } catch {
    return { status: "skipped", reason: "GitHub CLI is unavailable" } as const;
  }
}

export async function runLiveGitHubSmoke() {
  if (process.env.FACTORY_TEST_LIVE_GITHUB !== "1" || !process.env.FACTORY_TEST_REPOSITORY) {
    return { status: "skipped", reason: "FACTORY_TEST_LIVE_GITHUB or FACTORY_TEST_REPOSITORY is not set" } as const;
  }
  const readiness = await githubReadiness();
  if (readiness.status !== "healthy") {
    return { status: "skipped", reason: "GitHub CLI is unavailable or not authenticated", readiness } as const;
  }
  const [owner, name] = process.env.FACTORY_TEST_REPOSITORY.split("/");
  const github = new GhGitHubProvider({
    repository: `${owner}/${name}`,
    owner: owner!,
    projectNumber: Number(process.env.FACTORY_TEST_PROJECT_NUMBER ?? 1),
    testBranch: process.env.FACTORY_TEST_BRANCH ?? "test",
  });
  const key = `smoke-${Date.now()}`;
  const operation = { run_id: "smoke", idempotency_key: `${key}:issue`, request_hash: "a".repeat(64) };
  try {
    const issue = await github.createIssue({ title: `[smoke] factory live check ${key}`, body: "Automated smoke test. Safe to close." }, operation);
    const comment = await github.addComment(issue.number, "Smoke comment", { ...operation, idempotency_key: `${key}:comment` });
    const reconciled = await github.reconcileOperation(`${key}:issue`);
    const readBack = await github.getIssue(issue.number);
    return { status: "passed", issue: issue.number, comment: comment.id, reconciled: reconciled.state, state: readBack.state } as const;
  } catch (error) {
    return failure(error);
  }
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const provider = await runLiveProviderSmoke();
  const github = await runLiveGitHubSmoke();
  console.log(JSON.stringify({ provider, githubReadiness: await githubSmokeReadiness(), github }, null, 2));
  process.exitCode = [provider, github].some((result) => result.status === "failed") ? 1 : 0;
}
