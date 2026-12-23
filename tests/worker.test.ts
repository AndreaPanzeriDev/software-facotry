import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/index.js";
import { openCliContext, type CliContext, type CliRuntime } from "../src/cli/runtime.js";
import { executeWorkerPass } from "../src/cli/worker-command.js";
import { loadConfig } from "../src/cli/runtime.js";
import { createEnvironment, type ProcessLauncher, type StartedProcess } from "../src/environments/index.js";
import { conformingBehaviours } from "../src/evals/index.js";
import { WorkRepository } from "../src/persistence/work.js";
import { ProjectService } from "../src/projects/index.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import { approvedReview, technicalBehaviour, userBehaviour } from "./helpers/documentation.js";
import { RoleProvider } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

const CRITERION = "The file answer.txt contains the text 42";

class EvalLauncher implements ProcessLauncher {
  start(): StartedProcess {
    return { pid: 4242, stop: async () => undefined };
  }
}

async function prepared() {
  const workspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(workspace);
  await writeProjectConfiguration(repositoryPath, {
    id: "portal",
    name: "Portal",
    repository: "example-org/portal",
    githubProject: 1,
    verification: [{ id: "answer", command: "test -f answer.txt" }],
    preview: {
      adapter: "existing_command",
      command: ["eval-preview"],
      url: "http://127.0.0.1:4321",
      healthPath: "/health",
      reuseRunning: false,
      startIfNeeded: true,
    },
  });
  await writeFile(resolve(repositoryPath, ".factory/local.json"), JSON.stringify({
    schema_version: 1,
    providers: { default_profile: "scripted", profiles: { scripted: { provider: "opencode", model: "stub-model" } } },
  }), "utf8");
  const runtime: CliRuntime = {
    cwd: repositoryPath,
    env: { FACTORY_HOME: workspace.factoryHome },
    stdout: () => undefined,
    stderr: () => undefined,
  };
  const context: CliContext = await openCliContext(runtime);
  const loaded = await loadConfig(runtime);
  new ProjectService(context.database).register({
    id: loaded.config.project.id,
    name: loaded.config.project.name,
    repositoryOwner: loaded.config.project.repository.owner,
    repositoryName: loaded.config.project.repository.name,
    repositoryRemote: loaded.config.project.repository.remote,
    githubProjectOwner: loaded.config.project.github_project.owner,
    githubProjectNumber: loaded.config.project.github_project.number,
    config: loaded.config,
    configHash: loaded.configHash,
  });
  const github = new StubGitHubProvider();
  const environment = await createEnvironment({
    adapter: "existing_command",
    reuse_running: false,
    start_if_needed: true,
    stop_policy: "only_owned",
    url: "http://127.0.0.1:4321",
    healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
    config: { command: ["eval-preview"], start_timeout_seconds: 2 },
  }, {
    fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    launcher: new EvalLauncher(),
  });
  const provider = new RoleProvider({
    ...conformingBehaviours(),
    docs_user: userBehaviour(),
    docs_technical: technicalBehaviour(),
    docs_review: approvedReview,
  });
  return {
    workspace,
    context,
    github,
    dependencies: { providerFactory: () => provider, github, environment },
    release: async () => {
      context.database.close();
      await context.release();
      await workspace.cleanup();
    },
  };
}

async function seedReadyIssue(fixture: Awaited<ReturnType<typeof prepared>>, index: number): Promise<number> {
  const issue = await fixture.github.createIssue({
    title: `Create answer.txt ${index}`,
    body: "The project must contain a file named answer.txt with the text 42.",
    labels: [],
  }, { run_id: "seed", idempotency_key: `seed:${index}`, request_hash: "a".repeat(64) });
  const work = new WorkRepository(fixture.context.database);
  const item = work.createDraftWorkItem({
    id: `issue-${issue.number}`,
    projectId: "portal",
    title: issue.title,
    body: issue.body,
    acceptanceCriteria: [CRITERION],
  });
  work.attachIssue({ id: item.id, issueNumber: issue.number });
  work.authorizeReady(item.id);
  return issue.number;
}

describe("factory worker", () => {
  it("schedules ready work items up to max_concurrent_runs and mirrors the outcome on GitHub", async () => {
    const fixture = await prepared();
    try {
      const first = await seedReadyIssue(fixture, 1);
      const second = await seedReadyIssue(fixture, 2);

      const passOne = await executeWorkerPass(fixture.context, fixture.dependencies);
      expect(passOne.processed).toHaveLength(1);
      expect(passOne.processed[0]).toMatchObject({
        issueNumber: first,
        result: { state: "local_approval", stop: "human_gate" },
      });
      expect(passOne.processed[0]!.comment).toEqual(expect.any(String));
      const comments = await fixture.github.getIssueComments(first);
      expect(comments.at(-1)!.body).toContain("local_approval");
      expect(comments.at(-1)!.body).toContain("approve-local");
      expect(await fixture.github.getIssueComments(second)).toHaveLength(0);

      // The first item now has an active run at a human gate and is not scheduled again.
      const passTwo = await executeWorkerPass(fixture.context, fixture.dependencies);
      expect(passTwo.processed).toHaveLength(1);
      expect(passTwo.processed[0]).toMatchObject({ issueNumber: second, result: { state: "local_approval" } });
      expect(await fixture.github.getIssueComments(second)).toHaveLength(1);

      const passThree = await executeWorkerPass(fixture.context, fixture.dependencies);
      expect(passThree.processed).toHaveLength(0);
    } finally {
      await fixture.release();
    }
  });
});
