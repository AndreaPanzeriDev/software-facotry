import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import type { CliRuntime } from "../src/cli/runtime.js";
import { ProjectService } from "../src/projects/index.js";
import { StatsService } from "../src/stats/index.js";
import { createDatabaseHarness } from "./helpers/database.js";
import { createTestWorkspace } from "./helpers/workspace.js";

function seedRun(database: Awaited<ReturnType<typeof createDatabaseHarness>>, projectId: string, number: number) {
  const repository = database.repository;
  repository.createWorkItem({ id: `work-${number}`, projectId, githubIssueNumber: number, title: "Work", body: "", acceptanceCriteria: ["x"] });
  const run = repository.createRun({
    id: `run-${number}`,
    workItemId: `work-${number}`,
    projectId,
    baseBranch: "master",
    testBranch: "test",
    baseSha: "c".repeat(40),
    skillBundleVersion: "bundle",
    policyVersion: "policy",
    configHash: "f".repeat(64),
  });
  repository.transitionRun({ runId: run.id, expectedState: "preflight", eventType: "PREFLIGHT_PASSED", toState: "building", headSha: "a".repeat(40) });
  repository.createAttempt({ id: `attempt-${number}`, runId: run.id, role: "build", ordinal: 1, provider: "stub", model: "stub-model", skillVersions: {}, input: {} });
  repository.startAttempt(run.id, `attempt-${number}`);
  repository.completeAttempt({ runId: run.id, attemptId: `attempt-${number}`, status: "succeeded", output: {} });
  repository.recordFinding({
    id: `finding-${number}`, runId: run.id, reviewRound: 1, owner: "build", class: "Bug", severity: "blocker",
    location: "x:1", description: "finding", evidence: [], introducedHeadSha: "a".repeat(40),
  });
  database.database.prepare("INSERT INTO approvals (id, run_id, kind, head_sha, actor_id, actor_type, decision, created_at) VALUES (?, ?, 'local', ?, 'user-1', 'user', 'approved', ?)")
    .run(`approval-${number}`, run.id, "a".repeat(40), new Date().toISOString());
  database.database.prepare("INSERT INTO evidence (id, run_id, type, uri, sha256, head_sha, media_type, privacy, metadata_json, created_at) VALUES (?, ?, 'screenshot', 'docs/assets/a.png', ?, ?, 'image/png', 'review_required', '{}', ?)")
    .run(`evidence-${number}`, run.id, "b".repeat(64), "a".repeat(40), new Date().toISOString());
  repository.appendEvent(run.id, "AGENT_USAGE", "building", { type: "usage", inputTokens: 100, outputTokens: 20, cost: 0.5 });
  return run;
}

describe("ProjectService and StatsService", () => {
  it("registers, updates and lists projects", async () => {
    const harness = await createDatabaseHarness();
    try {
      const projects = new ProjectService(harness.database);
      const base = {
        id: "project-2", name: "Second", repositoryOwner: "example-org", repositoryName: "second",
        repositoryRemote: "https://github.com/example-org/second", githubProjectOwner: "example-org",
        githubProjectNumber: 2, config: {}, configHash: "e".repeat(64),
      };
      projects.register(base);
      projects.register({ ...base, name: "Renamed", configHash: "d".repeat(64) });
      const listed = projects.list();
      expect(listed.map((project) => project.id)).toEqual(["project-1", "project-2"]);
      expect(projects.get("project-2")).toMatchObject({ name: "Renamed", configHash: "d".repeat(64) });
      expect(projects.require("project-1").repositoryName).toBe("portal");
      expect(() => projects.require("missing")).toThrowError(expect.objectContaining({ code: "project_not_found" }));
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps statistics isolated per project and sums them overall", async () => {
    const harness = await createDatabaseHarness();
    try {
      new ProjectService(harness.database).register({
        id: "project-2", name: "Second", repositoryOwner: "example-org", repositoryName: "second",
        repositoryRemote: "https://github.com/example-org/second", githubProjectOwner: "example-org",
        githubProjectNumber: 2, config: {}, configHash: "e".repeat(64),
      });
      const first = seedRun(harness, "project-1", 101);
      const second = seedRun(harness, "project-2", 202);
      const stats = new StatsService(harness.database);

      const projectOne = stats.forProject("project-1");
      expect(projectOne.runs.byState).toEqual({ preflight: 1, building: 1 });
      expect(projectOne.attempts).toEqual([{ scope: "run", role: "build", total: 1, succeeded: 1, failed: 0, averageSeconds: expect.anything() }]);
      expect(projectOne.findings).toMatchObject({ total: 1, open: 1, byClass: { Bug: 1 }, bySeverity: { blocker: 1 } });
      expect(projectOne.approvals).toEqual({ local: 1 });
      expect(projectOne.evidence).toEqual({ screenshot: 1 });
      expect(projectOne.usage).toEqual({ inputTokens: 100, outputTokens: 20, cost: 0.5 });

      const projectTwo = stats.forProject("project-2");
      expect(projectTwo.runs.total).toBe(1);
      expect(projectTwo.findings.total).toBe(1);
      expect(first.id).not.toBe(second.id);
      expect(new ProjectService(harness.database).list()).toEqual([
        expect.objectContaining({ id: "project-1", runs: 2, activeRuns: 2 }),
        expect.objectContaining({ id: "project-2", runs: 1, activeRuns: 1 }),
      ]);
      expect(stats.forProject(null).runs.total).toBe(3);
      expect(stats.forProject(null).usage.cost).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("project-aware CLI", () => {
  async function runtimeWithProject() {
    const workspace = await createTestWorkspace();
    const output: string[] = [];
    const errors: string[] = [];
    const runtime: CliRuntime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdout: (line) => output.push(line),
      stderr: (line) => errors.push(line),
    };
    await mkdir(resolve(workspace.root, ".factory"), { recursive: true });
    await writeFile(resolve(workspace.root, ".factory/project.json"), JSON.stringify({
      schema_version: 1,
      project: {
        id: "portal",
        name: "Portal",
        repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
        github_project: { owner: "example-org", number: 1 },
      },
      verification: { commands: [{ id: "tests", command: "pnpm test", stages: ["test_verification", "master_pr"], timeout_seconds: 60 }] },
      branches: { production: "master", test: "test", feature_prefix: "factory/" },
    }));
    return { workspace, runtime, output, errors };
  }

  it("registers the project on setup and scopes status and stats", async () => {
    const { workspace, runtime, output } = await runtimeWithProject();
    try {
      expect(await runCli([
        "setup", "--id", "portal", "--name", "Portal", "--repository", "example-org/portal",
        "--github-project", "1", "--verify", "pnpm test",
      ], runtime)).toBe(0);

      expect(await runCli(["projects"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!).projects).toEqual([expect.objectContaining({ id: "portal", repository: "example-org/portal" })]);

      expect(await runCli(["status"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!)).toMatchObject({ project: "portal", runs: [] });
      expect(await runCli(["status", "--all"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!).project).toBeUndefined();

      expect(await runCli(["stats"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!)).toMatchObject({ projectId: "portal", runs: { total: 0 } });
      expect(await runCli(["stats", "--all"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!).projectId).toBeNull();
    } finally {
      await workspace.cleanup();
    }
  });
});
