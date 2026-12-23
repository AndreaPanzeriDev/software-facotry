import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/index.js";
import { bootstrapDocumentation } from "../src/documentation/index.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { FEATURE, PATHS, approvedReview, technicalBehaviour, userBehaviour, type DocRoleBehaviour } from "./helpers/documentation.js";
import { RoleProvider } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

const workItem = { id: "bootstrap", github_issue_number: null, title: "Bootstrap", body: "", acceptance_criteria: [] };

async function createBootstrapHarness() {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  const github = new StubGitHubProvider();
  return {
    database,
    gitWorkspace,
    repositoryPath,
    github,
    run(user: DocRoleBehaviour, technical: DocRoleBehaviour, maxRounds?: number) {
      const provider = new RoleProvider({ docs_user: user, docs_technical: technical, docs_review: approvedReview });
      return bootstrapDocumentation({
        database: database.database,
        projectId: "project-1",
        projectRoot: repositoryPath,
        productionBranch: "master",
        paths: PATHS,
        project,
        workItem,
        previewUrl: "http://127.0.0.1:4321",
        providers: { user: provider, technical: provider, review: provider },
        github,
        ...(maxRounds ? { maxRounds } : {}),
      });
    },
  };
}

async function cleanup(harness: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await harness.database.cleanup();
  await harness.gitWorkspace.cleanup();
}

describe("bootstrapDocumentation", () => {
  it("opens a draft pull request to production and never merges it", async () => {
    const harness = await createBootstrapHarness();
    try {
      const result = await harness.run(userBehaviour(), technicalBehaviour());
      expect(result.status).toBe("pull_request");
      expect(result.prUrl).toContain("/pull/1");
      expect(result.result?.coverage.covered).toEqual([FEATURE]);
      const pullRequest = await harness.github.getPullRequest(1);
      expect(pullRequest).toMatchObject({ baseRefName: "master", state: "OPEN", draft: true, headRefName: result.branch });
      const { stdout: remote } = await execFileAsync("git", ["--git-dir", `${harness.gitWorkspace.root}/remote.git`, "rev-parse", `refs/heads/${result.branch}`]);
      expect(remote.trim()).toBe(result.headSha);
      expect(harness.github.calls.some((call) => call.method === "mergeTestPullRequest")).toBe(false);
    } finally {
      await cleanup(harness);
    }
  });

  it("reports an aligned project without opening a pull request", async () => {
    const harness = await createBootstrapHarness();
    try {
      const result = await harness.run(userBehaviour({ write: false, screenshot: "none" }), technicalBehaviour(FEATURE, false));
      expect(result.status).toBe("unchanged");
      expect(harness.github.calls).toHaveLength(0);
    } finally {
      await cleanup(harness);
    }
  });

  it("keeps the branch without a pull request when coverage is incomplete", async () => {
    const harness = await createBootstrapHarness();
    try {
      const result = await harness.run(userBehaviour(), technicalBehaviour("other-feature"), 1);
      expect(result.status).toBe("incomplete");
      expect(result.result?.coverage.missing).toContain(FEATURE);
      expect(harness.github.calls.some((call) => call.method === "createPullRequest")).toBe(false);
    } finally {
      await cleanup(harness);
    }
  });
});
