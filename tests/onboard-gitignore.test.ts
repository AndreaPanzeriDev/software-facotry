import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runOnboard } from "../src/setup/index.js";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/setup/command-runner.js";
import { PROJECT_STATUS_OPTIONS } from "../src/projects/project-status.js";
import { createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
}

function fakeGhRunner(): CommandRunner {
  const statusOptions = PROJECT_STATUS_OPTIONS.map((option, index) => ({
    id: `S${index + 1}`,
    name: option.name,
    color: option.color,
    description: option.description,
  }));
  return {
    async run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
      if (command === "gh") {
        if (args[0] === "auth" && args[1] === "status") {
          return { code: 0, stdout: "", stderr: "Logged in to github.com\n  Token scopes: 'gist', 'project', 'repo'\n" };
        }
        if (args[0] === "repo" && args[1] === "view") {
          return { code: 0, stdout: JSON.stringify({ viewerPermission: "ADMIN", defaultBranchRef: { name: "master" } }), stderr: "" };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          const body = JSON.parse(options.input ?? "{}") as { query: string };
          if (body.query.includes("updateProjectV2Field")) {
            return { code: 0, stdout: JSON.stringify({ data: { updateProjectV2Field: { projectV2Field: { id: "FIELD" } } } }), stderr: "" };
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repositoryOwner: {
                  projectV2: {
                    id: "PVT_1",
                    number: 42,
                    title: "Project",
                    closed: false,
                    fields: { nodes: [{ id: "FIELD", name: "Status", options: statusOptions }] },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
      }
      try {
        const result = await execFileAsync(command, args, { cwd: options.cwd, timeout: options.timeoutMs });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? String(error) };
      }
    },
  };
}

async function projectWithRemoteMasterAhead() {
  const workspace = await createTestWorkspace();
  const project = join(workspace.root, "solitario");
  const remote = join(workspace.root, "example-org", "solitario.git");
  await mkdir(project, { recursive: true });
  await mkdir(join(workspace.root, "example-org"), { recursive: true });
  await execFileAsync("git", ["init", "--initial-branch=master", project]);
  await git(project, ["config", "user.name", "Onboard Test"]);
  await git(project, ["config", "user.email", "onboard@example.invalid"]);
  await writeFile(join(project, ".gitignore"), "node_modules/\n");
  await writeFile(join(project, "README.md"), "# test\n");
  await git(project, ["add", ".gitignore", "README.md"]);
  await git(project, ["commit", "-m", "init"]);
  await git(project, ["branch", "test"]);
  await execFileAsync("git", ["init", "--bare", remote]);
  await git(project, ["remote", "add", "origin", `file://${remote}`]);
  await git(project, ["push", "origin", "master", "test"]);

  // A commit on remote master also changes .gitignore (and adds the factory config).
  const clone = await mkdtemp(join(workspace.root, "github-"));
  await execFileAsync("git", ["clone", "-q", remote, clone]);
  await git(clone, ["config", "user.name", "GitHub"]);
  await git(clone, ["config", "user.email", "github@example.invalid"]);
  await writeFile(join(clone, ".gitignore"), "node_modules/\n.env\n");
  await mkdir(join(clone, ".factory"), { recursive: true });
  await writeFile(join(clone, ".factory/project.json"), "{}\n");
  await git(clone, ["add", ".gitignore", ".factory/project.json"]);
  await git(clone, ["commit", "-m", "chore: configure software factory"]);
  await git(clone, ["push", "origin", "master"]);
  return { workspace, project, remote };
}

describe("onboarding with a dirty .gitignore", () => {
  it("restores factory-only .gitignore changes before pulling production and merges them again", async () => {
    const { workspace, project } = await projectWithRemoteMasterAhead();
    try {
      // Older setup-container versions appended these lines before onboarding.
      const original = await readFile(join(project, ".gitignore"), "utf8");
      await writeFile(
        join(project, ".gitignore"),
        `${original}/software-factory/\n.factory/local.json\n.factory/backups/\n.factory/worktrees/\n.factory/ui/\n`,
      );
      const remoteHead = await git(project, ["ls-remote", "origin", "refs/heads/master"]);
      const remoteSha = remoteHead.split(/\s+/)[0]!;

      const result = await runOnboard(
        {
          projectRoot: project,
          yes: true,
          repository: "example-org/solitario",
          githubProject: 42,
          skipProviderCheck: true,
          skipVerifyRun: true,
          commit: false,
        },
        { runner: fakeGhRunner(), env: { FACTORY_HOME: workspace.factoryHome } },
      );
      expect(result.status).toBe("configured");
      expect(await git(project, ["rev-parse", "HEAD"])).toBe(remoteSha);
      const gitignore = await readFile(join(project, ".gitignore"), "utf8");
      expect(gitignore).toContain("node_modules/");
      expect(gitignore).toContain(".env");
      expect(gitignore).toContain("/software-factory/");
      expect(gitignore).toContain(".factory/local.json");
      expect(gitignore.match(/^\/software-factory\/$/gm)).toHaveLength(1);
      const projectConfig = JSON.parse(await readFile(join(project, ".factory/project.json"), "utf8")) as { project: { id: string; github_project: { number: number } } };
      expect(projectConfig.project.id).toBe("solitario");
      expect(projectConfig.project.github_project.number).toBe(42);
    } finally {
      await workspace.cleanup();
    }
  });

  it("still refuses non-factory .gitignore edits before switching or pulling", async () => {
    const { workspace, project } = await projectWithRemoteMasterAhead();
    try {
      await writeFile(join(project, ".gitignore"), "node_modules/\nmy-custom-ignore/\n");
      const before = await git(project, ["rev-parse", "HEAD"]);
      await expect(runOnboard(
        {
          projectRoot: project,
          yes: true,
          repository: "example-org/solitario",
          githubProject: 42,
          skipProviderCheck: true,
          skipVerifyRun: true,
          commit: false,
        },
        { runner: fakeGhRunner(), env: { FACTORY_HOME: workspace.factoryHome } },
      )).rejects.toMatchObject({ code: "onboard_worktree_dirty" });
      expect(await git(project, ["rev-parse", "HEAD"])).toBe(before);
      expect(await readFile(join(project, ".gitignore"), "utf8")).toContain("my-custom-ignore/");
    } finally {
      await workspace.cleanup();
    }
  });
});
