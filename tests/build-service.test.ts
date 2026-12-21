import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AgentExecutionOptions, AgentProvider } from "../src/agents/index.js";
import type { AttemptResult } from "../src/contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../src/contracts/generated/task-envelope.js";
import { BuildService, buildSkillsFor } from "../src/build/index.js";
import { GitRepository } from "../src/git/git-repository.js";
import { WorkRepository } from "../src/persistence/work.js";
import { VendoredSkillRegistry } from "../src/skills/vendored-registry.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

const buildResult = {
  implementation_summary: "Added the export endpoint and its test",
  acceptance_claims: [{ criterion: "The orders page offers a CSV download", implementation: "src/export.ts", evidence: ["src/export.ts:1"] }],
  decisions: [],
};

class FakeBuildProvider implements AgentProvider {
  readonly prompts: string[] = [];

  constructor(private readonly behaviour: (task: TaskEnvelope) => Promise<AttemptResult> | AttemptResult) {}

  manifest() {
    return { id: "fake-build", version: "1.0.0", capabilities: { github_write: false } };
  }

  async discoverModels() {
    return [{
      provider: "fake-build",
      model: "stub-model",
      capabilities: {
        reasoning: "high" as const,
        structuredOutput: true,
        toolUse: true,
        shell: true,
        repositoryEditing: true,
        browser: false,
        streaming: true,
        webSearch: false,
        webFetch: false,
      },
    }];
  }

  async healthCheck() {
    return { status: "healthy" as const, checks: [{ id: "fake", status: "passed" as const }] };
  }

  async execute(task: TaskEnvelope, _options: AgentExecutionOptions): Promise<AttemptResult> {
    this.prompts.push(task.prompt ?? "");
    return this.behaviour(task);
  }

  async cancel(): Promise<void> {}
}

function attempt(task: TaskEnvelope, overrides: Partial<AttemptResult> = {}): AttemptResult {
  return {
    schema_version: 1,
    attempt_id: task.attempt_id,
    status: "completed",
    head_sha: task.base_sha,
    summary: "Built",
    artifacts: [],
    checks: [],
    findings: [],
    uncertainties: [],
    remaining_work: [],
    ...overrides,
  } as AttemptResult;
}

async function createBuildHarness() {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  const git = new GitRepository({ repositoryPath });
  const work = new WorkRepository(database.database);
  const service = new BuildService(database.repository, work, database.workflow, git);
  const item = work.createDraftWorkItem({
    id: "build-item",
    projectId: "project-1",
    title: "Add CSV export",
    body: "Users need CSV export",
    acceptanceCriteria: ["The orders page offers a CSV download"],
    kind: "feature",
  });
  work.attachIssue({ id: item.id, issueNumber: 4242 });
  const startInput = {
    projectId: "project-1",
    workItemId: item.id,
    productionBranch: "master",
    testBranch: "test",
    verificationCommands: ["pnpm test"],
    configHash: "f".repeat(64),
    skillBundleVersion: "bundle-1",
    policyVersion: "policy-1",
  };
  return { database, gitWorkspace, git, work, service, item: item.id, startInput, repositoryPath };
}

async function cleanup(harness: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await harness.database.cleanup();
  await harness.gitWorkspace.cleanup();
}

describe("BuildService start", () => {
  it("refuses a work item that is not authorized for Ready", async () => {
    const harness = await createBuildHarness();
    try {
      await expect(harness.service.startRun(harness.startInput)).rejects.toMatchObject({ code: "preflight_failed" });
      expect(harness.database.repository.getActiveRun(harness.item)).toBeNull();
    } finally {
      await cleanup(harness);
    }
  });

  it("creates an isolated worktree from the production branch and enters building", async () => {
    const harness = await createBuildHarness();
    try {
      harness.work.authorizeReady(harness.item);
      const { stdout: masterHead } = await execFileAsync("git", ["-C", harness.repositoryPath, "rev-parse", "master"]);
      const started = await harness.service.startRun(harness.startInput);
      expect(started.run.state).toBe("building");
      expect(started.run.baseSha).toBe(masterHead.trim());
      expect(started.branch).toBe(`factory/${started.run.id}`);
      const { stdout: branch } = await execFileAsync("git", ["-C", started.worktreePath, "branch", "--show-current"]);
      expect(branch.trim()).toBe(started.branch);
      await expect(harness.service.startRun(harness.startInput)).rejects.toMatchObject({ code: "preflight_failed" });
    } finally {
      await cleanup(harness);
    }
  });
});

describe("BuildService execute", () => {
  async function started() {
    const harness = await createBuildHarness();
    harness.work.authorizeReady(harness.item);
    const run = await harness.service.startRun(harness.startInput);
    return { harness, run };
  }

  it("commits and pushes the produced change and advances the run to QA", async () => {
    const { harness, run } = await started();
    try {
      const provider = new FakeBuildProvider(async (task) => {
        await writeFile(resolve(task.workspace_path, "export.ts"), "export const csv = true;\n");
        return attempt(task, { result: buildResult });
      });
      const outcome = await harness.service.executeBuild({ runId: run.run.id, provider, project });
      const stored = harness.database.workflow.getRun(run.run.id);
      expect(stored.state).toBe("qa");
      expect(stored.headSha).toBe(outcome.headSha);
      const { stdout: subject } = await execFileAsync("git", ["-C", outcome.worktreePath, "log", "-1", "--pretty=%s"]);
      expect(subject.trim()).toBe("feat: Add CSV export");
      const { stdout: remoteHead } = await execFileAsync("git", ["--git-dir", `${harness.gitWorkspace.root}/remote.git`, "rev-parse", `refs/heads/${run.branch}`]);
      expect(remoteHead.trim()).toBe(outcome.headSha);
      expect(provider.prompts[0]).toContain("factory-build");
      expect(provider.prompts[0]).toContain("mattpocock:tdd");
      expect(provider.prompts[0]).toContain("ponytail:ponytail");
      expect(harness.database.database.prepare("SELECT role, status FROM attempts WHERE run_id = ?").get(run.run.id))
        .toMatchObject({ role: "build", status: "succeeded" });
    } finally {
      await cleanup(harness);
    }
  });

  it("requires a structured build result", async () => {
    const { harness, run } = await started();
    try {
      const provider = new FakeBuildProvider(async (task) => {
        await writeFile(resolve(task.workspace_path, "export.ts"), "x\n");
        return attempt(task);
      });
      await expect(harness.service.executeBuild({ runId: run.run.id, provider, project }))
        .rejects.toMatchObject({ code: "role_result_missing" });
      expect(harness.database.workflow.getRun(run.run.id).state).toBe("building");
    } finally {
      await cleanup(harness);
    }
  });

  it("keeps the run in building when the role does not complete", async () => {
    const { harness, run } = await started();
    try {
      const provider = new FakeBuildProvider((task) => attempt(task, { status: "partial", result: buildResult, remaining_work: ["finish export"] }));
      await expect(harness.service.executeBuild({ runId: run.run.id, provider, project }))
        .rejects.toMatchObject({ code: "build_not_completed" });
      expect(harness.database.workflow.getRun(run.run.id).state).toBe("building");
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects a build with no changes", async () => {
    const { harness, run } = await started();
    try {
      const provider = new FakeBuildProvider((task) => attempt(task, { result: buildResult }));
      await expect(harness.service.executeBuild({ runId: run.run.id, provider, project }))
        .rejects.toMatchObject({ code: "build_no_changes" });
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects commits created by the role", async () => {
    const { harness, run } = await started();
    try {
      const provider = new FakeBuildProvider(async (task) => {
        await writeFile(resolve(task.workspace_path, "export.ts"), "x\n");
        await execFileAsync("git", ["-C", task.workspace_path, "add", "export.ts"]);
        await execFileAsync("git", ["-C", task.workspace_path, "-c", "user.name=Agent", "-c", "user.email=agent@example.invalid", "commit", "-m", "agent commit"]);
        return attempt(task, { result: buildResult });
      });
      await expect(harness.service.executeBuild({ runId: run.run.id, provider, project }))
        .rejects.toMatchObject({ code: "agent_committed_changes" });
      expect(harness.database.workflow.getRun(run.run.id).state).toBe("building");
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects a result that reports the wrong HEAD", async () => {
    const { harness, run } = await started();
    try {
      const provider = new FakeBuildProvider(async (task) => {
        await writeFile(resolve(task.workspace_path, "export.ts"), "x\n");
        return attempt(task, { head_sha: "b".repeat(40), result: buildResult });
      });
      await expect(harness.service.executeBuild({ runId: run.run.id, provider, project }))
        .rejects.toMatchObject({ code: "build_result_head_mismatch" });
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects a forbidden path and preserves the worktree for inspection", async () => {
    const { harness, run } = await started();
    try {
      const forbidden = new FakeBuildProvider(async (task) => {
        await mkdir(resolve(task.workspace_path, ".factory"), { recursive: true });
        await writeFile(resolve(task.workspace_path, ".factory/notes.md"), "x\n");
        return attempt(task, { result: buildResult });
      });
      await expect(harness.service.executeBuild({ runId: run.run.id, provider: forbidden, project }))
        .rejects.toMatchObject({ code: "build_forbidden_path" });
      expect(harness.database.workflow.getRun(run.run.id).state).toBe("building");
      expect(await harness.git.changedPaths(run.worktreePath)).toEqual([".factory/notes.md"]);
    } finally {
      await cleanup(harness);
    }
  });

  it("refuses to stage a secret-bearing path", async () => {
    const { harness, run } = await started();
    try {
      const secret = new FakeBuildProvider(async (task) => {
        await writeFile(resolve(task.workspace_path, ".env.local"), "TOKEN=secret\n");
        return attempt(task, { result: buildResult });
      });
      await expect(harness.service.executeBuild({ runId: run.run.id, provider: secret, project }))
        .rejects.toMatchObject({ code: "secret_path_forbidden" });
      expect(harness.database.workflow.getRun(run.run.id).state).toBe("building");
    } finally {
      await cleanup(harness);
    }
  });
});

describe("build skill composition", () => {
  it("selects vendored skills by kind and always adds the fixed set", () => {
    expect(buildSkillsFor("bug")).toEqual([
      "mattpocock:diagnosing-bugs", "mattpocock:tdd",
      "ponytail:ponytail", "superpowers:verification-before-completion", "mattpocock:code-review",
    ]);
    expect(buildSkillsFor(null)[0]).toBe("mattpocock:tdd");
    expect(buildSkillsFor("docs").slice(0, 3)).toEqual([
      "ponytail:ponytail", "superpowers:verification-before-completion", "mattpocock:code-review",
    ]);
  });

  it("reads vendored skill instructions from the bundled copies", () => {
    const vendored = VendoredSkillRegistry.load();
    expect(vendored.list()).toHaveLength(31);
    expect(vendored.prompt("mattpocock:tdd").length).toBeGreaterThan(100);
    expect(vendored.versions(["mattpocock:tdd"])["mattpocock:tdd"]).toMatch(/^[a-f0-9]{12}$/);
    expect(() => vendored.get("missing:skill")).toThrowError(expect.objectContaining({ code: "vendored_skill_not_found" }));
  });
});
