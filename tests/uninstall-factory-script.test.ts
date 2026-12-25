import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { openFactoryDatabase } from "../src/persistence/database.js";
import { RunRepository } from "../src/persistence/runs.js";
import { createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const scriptPath = join(repoRoot, "scripts/uninstall-factory.sh");

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function makeProject(root: string, name = "my-sandbox"): Promise<string> {
  const project = join(root, name);
  await mkdir(project, { recursive: true });
  await execFileAsync("git", ["init", "--initial-branch=master", project]);
  await execFileAsync("git", ["-C", project, "config", "user.name", "Test"]);
  await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
  await writeFile(join(project, "README.md"), "# test\n");
  await execFileAsync("git", ["-C", project, "add", "README.md"]);
  await execFileAsync("git", ["-C", project, "commit", "-m", "init"]);
  return project;
}

function derivedNames(project: string): { container: string; image: string } {
  const slug = basename(project).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  const hash = createHash("sha256").update(project).digest("hex").slice(0, 8);
  return {
    container: `sf-${slug}-${hash}`,
    image: `software-factory-local:${slug}-${hash}`,
  };
}

interface FakeEngineOptions {
  containerExists?: boolean;
  imageExists?: boolean;
  managed?: string;
  projectDir?: string;
  running?: boolean;
  image?: string;
  otherUsers?: string[];
}

/** Fake docker/podman CLI backed by marker files so every test is isolated. */
async function installFakeEngine(binDir: string, engine: string, state: string, options: FakeEngineOptions = {}): Promise<void> {
  await mkdir(binDir, { recursive: true });
  const script = `#!/usr/bin/env bash
set -euo pipefail
state="${state}"
printf '%s %s\\n' "$(basename "$0")" "$*" >> "$state.log"
cmd="\${1:-}"
if [ "$cmd" = "info" ]; then exit 0; fi
if [ "$cmd" = "container" ] && [ "\${2:-}" = "inspect" ]; then
  [ -f "$state.container" ] && exit 0 || exit 1
fi
if [ "$cmd" = "inspect" ]; then
  format="\${3:-}"
  case "$format" in
    *software-factory.managed*) cat "$state.managed" 2>/dev/null || true ;;
    *software-factory.project-dir*) cat "$state.project_dir" 2>/dev/null || true ;;
    *State.Running*) cat "$state.running" 2>/dev/null || true ;;
    *Config.Image*) cat "$state.image" 2>/dev/null || true ;;
    *) printf '\\n' ;;
  esac
  exit 0
fi
if [ "$cmd" = "image" ] && [ "\${2:-}" = "inspect" ]; then
  [ -f "$state.image_exists" ] && exit 0 || exit 1
fi
if [ "$cmd" = "image" ] && [ "\${2:-}" = "rm" ]; then
  rm -f "$state.image_exists"
  exit 0
fi
if [ "$cmd" = "rm" ] && [ "\${2:-}" = "-f" ]; then
  rm -f "$state.container"
  exit 0
fi
if [ "$cmd" = "ps" ]; then
  [ -f "$state.other_users" ] && cat "$state.other_users"
  exit 0
fi
exit 0
`;
  const path = join(binDir, engine);
  await writeFile(path, script, { mode: 0o755 });
  await chmod(path, 0o755);
  if (options.containerExists) await writeFile(`${state}.container`, "1");
  if (options.imageExists) await writeFile(`${state}.image_exists`, "1");
  await writeFile(`${state}.managed`, options.managed ?? "true");
  await writeFile(`${state}.project_dir`, options.projectDir ?? "");
  await writeFile(`${state}.running`, options.running ? "true" : "false");
  await writeFile(`${state}.image`, options.image ?? "");
  if (options.otherUsers?.length) await writeFile(`${state}.other_users`, `${options.otherUsers.join("\n")}\n`);
}

async function writeStateDir(project: string, containerName: string): Promise<void> {
  const stateDir = join(project, "software-factory");
  await mkdir(join(stateDir, "bin"), { recursive: true });
  await mkdir(join(stateDir, "state"), { recursive: true });
  await mkdir(join(stateDir, "home"), { recursive: true });
  await writeFile(join(stateDir, "runtime.env"), `ENGINE=docker\nCONTAINER_NAME=${containerName}\nPROJECT_DIR=${project}\n`);
  await writeFile(join(stateDir, "bin/factory"), "#!/usr/bin/env bash\n");
  await writeFile(join(stateDir, "Containerfile"), "FROM scratch\n");
  await writeFile(join(stateDir, ".env"), "OPENROUTER_API_KEY=redacted\n");
  await writeFile(join(stateDir, "state/factory.db"), "");
}

async function writeLocalFactory(project: string): Promise<void> {
  await mkdir(join(project, ".factory/backups"), { recursive: true });
  await mkdir(join(project, ".factory/ui"), { recursive: true });
  await writeFile(join(project, ".factory/local.json"), "{}\n");
  await writeFile(join(project, ".factory/backups/project-old.json"), "{}\n");
  await writeFile(join(project, ".factory/ui/index.html"), "<!doctype html>\n");
}

async function commitTrackedFactoryConfig(project: string, id = "portal"): Promise<void> {
  await mkdir(join(project, ".factory"), { recursive: true });
  await writeFile(join(project, ".factory/project.json"), `${JSON.stringify({ schema_version: 1, project: { id } }, null, 2)}\n`);
  await writeFile(join(project, ".gitignore"), "node_modules/\n/software-factory/\n.factory/local.json\n.factory/backups/\n.factory/worktrees/\n.factory/ui/\n");
  await execFileAsync("git", ["-C", project, "add", ".factory/project.json", ".gitignore"]);
  await execFileAsync("git", ["-C", project, "commit", "-m", "configure factory"]);
}

async function runScript(project: string, args: string[], env: NodeJS.ProcessEnv) {
  return execFileAsync("bash", [scriptPath, ...args], { cwd: project, env });
}

describe("scripts/uninstall-factory.sh", () => {
  it("has valid bash syntax", async () => {
    await execFileAsync("bash", ["-n", scriptPath]);
  });

  it("dry-run reports the plan without changing files or calling destructive engine commands", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const names = derivedNames(project);
      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState, {
        containerExists: true,
        imageExists: true,
        projectDir: project,
        image: names.image,
      });
      await writeStateDir(project, names.container);
      await writeLocalFactory(project);
      await commitTrackedFactoryConfig(project);

      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      const { stdout } = await runScript(project, ["--dry-run", "--yes", "--engine", "docker"], env);
      expect(stdout).toContain("Software Factory uninstall plan");
      expect(stdout).toContain("Dry run complete");
      expect(stdout).toContain(names.container);
      expect(stdout).toContain("GitHub:           left untouched");
      expect(await exists(join(project, "software-factory/runtime.env"))).toBe(true);
      expect(await exists(join(project, ".factory/local.json"))).toBe(true);
      expect(await exists(join(project, ".factory/project.json"))).toBe(true);
      const log = await readFile(`${fakeState}.log`, "utf8");
      expect(log).not.toContain(" rm ");
      expect(log).not.toContain("image rm");
    } finally {
      await workspace.cleanup();
    }
  });

  it("removes a managed container, its image, state directory and local .factory data while keeping tracked files", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const names = derivedNames(project);
      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState, {
        containerExists: true,
        imageExists: true,
        projectDir: project,
        image: names.image,
      });
      await writeStateDir(project, names.container);
      await writeLocalFactory(project);
      await commitTrackedFactoryConfig(project);
      // A real git worktree under .factory/worktrees is removed via git worktree remove.
      await execFileAsync("git", ["-C", project, "worktree", "add", "-q", "-b", "factory/clean", join(project, ".factory/worktrees/run-clean"), "master"]);

      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      const { stdout } = await runScript(project, ["--yes", "--engine", "docker"], env);
      expect(stdout).toContain("Removed:");
      expect(stdout).toContain("GitHub was not touched");
      expect(await exists(join(project, "software-factory"))).toBe(false);
      expect(await exists(join(project, ".factory/local.json"))).toBe(false);
      expect(await exists(join(project, ".factory/backups"))).toBe(false);
      expect(await exists(join(project, ".factory/ui"))).toBe(false);
      expect(await exists(join(project, ".factory/worktrees"))).toBe(false);
      expect(await exists(join(project, ".factory/project.json"))).toBe(true);
      const gitignore = await readFile(join(project, ".gitignore"), "utf8");
      expect(gitignore).toContain("/software-factory/");
      expect(gitignore).toContain("node_modules/");
      const worktreeList = (await execFileAsync("git", ["-C", project, "worktree", "list"])).stdout;
      expect(worktreeList).not.toContain(".factory/worktrees");

      const log = await readFile(`${fakeState}.log`, "utf8");
      expect(log).toContain(`docker rm -f ${names.container}`);
      expect(log).toContain(`docker image rm ${names.image}`);
    } finally {
      await workspace.cleanup();
    }
  });

  it("refuses a container whose labels belong to another project", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const names = derivedNames(project);
      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState, {
        containerExists: true,
        imageExists: false,
        projectDir: "/some/other/project",
        image: names.image,
      });
      await writeStateDir(project, names.container);

      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      const result = await runScript(project, ["--yes", "--engine", "docker"], env).then(
        (success) => success,
        (error: { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
      );
      expect(result.stderr).toContain("Refusing to remove container");
      expect(await exists(join(project, "software-factory"))).toBe(false);
      const log = await readFile(`${fakeState}.log`, "utf8");
      expect(log).not.toContain(" rm ");
    } finally {
      await workspace.cleanup();
    }
  });

  it("requires --force to remove a running container and skipped dirty worktrees", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const names = derivedNames(project);
      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState, {
        containerExists: true,
        imageExists: true,
        projectDir: project,
        running: true,
        image: names.image,
      });
      await writeStateDir(project, names.container);
      await commitTrackedFactoryConfig(project);
      const dirtyWorktree = join(project, ".factory/worktrees/run-dirty");
      await execFileAsync("git", ["-C", project, "worktree", "add", "-q", "-b", "factory/dirty", dirtyWorktree, "master"]);
      await writeFile(join(dirtyWorktree, "uncommitted.txt"), "keep me\n");

      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      const first = await runScript(project, ["--yes", "--engine", "docker"], env);
      expect(first.stdout).toContain("Skipped or left in place:");
      expect(first.stderr).toContain("running");
      expect(first.stderr).toContain("Skipping dirty worktree");
      expect(await exists(dirtyWorktree)).toBe(true);
      expect(await exists(dirtyWorktree + "/uncommitted.txt")).toBe(true);
      expect(await exists(join(project, "software-factory"))).toBe(false);
      let log = await readFile(`${fakeState}.log`, "utf8");
      expect(log).not.toContain(`docker rm -f ${names.container}`);

      // --force allows removing the running container and the dirty worktree.
      await writeStateDir(project, names.container);
      await installFakeEngine(binDir, "docker", fakeState, {
        containerExists: true,
        imageExists: true,
        projectDir: project,
        running: true,
        image: names.image,
      });
      const forced = await runScript(project, ["--yes", "--force", "--engine", "docker"], env);
      expect(forced.stdout).toContain("Removed:");
      expect(await exists(dirtyWorktree)).toBe(false);
      log = await readFile(`${fakeState}.log`, "utf8");
      expect(log).toContain(`docker rm -f ${names.container}`);
      expect(log).toContain(`docker image rm ${names.image}`);
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps an image still used by another container", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const names = derivedNames(project);
      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState, {
        containerExists: false,
        imageExists: true,
        projectDir: project,
        image: names.image,
        otherUsers: ["other-project-container"],
      });
      await writeStateDir(project, names.container);
      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      const { stdout } = await runScript(project, ["--yes", "--engine", "docker"], env);
      expect(stdout).toContain("in use by other containers");
      const log = await readFile(`${fakeState}.log`, "utf8");
      expect(log).not.toContain("image rm");
      expect(await exists(`${fakeState}.image_exists`)).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });

  it("--clean-repo stages project.json removal and strips only exact factory gitignore lines", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState);
      await commitTrackedFactoryConfig(project);
      const logBefore = (await execFileAsync("git", ["-C", project, "log", "--oneline"])).stdout.trim().split("\n").length;

      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      await runScript(project, ["--yes", "--engine", "docker", "--clean-repo"], env);
      expect(await exists(join(project, ".factory/project.json"))).toBe(false);
      const cached = (await execFileAsync("git", ["-C", project, "diff", "--cached", "--name-only"])).stdout;
      expect(cached).toContain(".factory/project.json");
      const gitignore = await readFile(join(project, ".gitignore"), "utf8");
      expect(gitignore).toContain("node_modules/");
      expect(gitignore).not.toContain("/software-factory/");
      expect(gitignore).not.toContain(".factory/local.json");
      // The script never commits or pushes.
      const logAfter = (await execFileAsync("git", ["-C", project, "log", "--oneline"])).stdout.trim().split("\n").length;
      expect(logAfter).toBe(logBefore);
    } finally {
      await workspace.cleanup();
    }
  });

  it("removes the native project registration and cascades runs with --force when active runs exist", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      await mkdir(join(project, ".factory"), { recursive: true });
      await writeFile(join(project, ".factory/project.json"), `${JSON.stringify({ schema_version: 1, project: { id: "portal" } })}\n`);
      const factoryHome = join(workspace.root, "factory-home");
      await mkdir(factoryHome, { recursive: true });
      const database = openFactoryDatabase(join(factoryHome, "factory.db"));
      const repository = new RunRepository(database);
      repository.createProject({
        id: "portal",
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
        projectId: "portal",
        githubIssueNumber: 1,
        title: "Task",
        body: "Task",
        acceptanceCriteria: ["It works"],
      });
      repository.createRun({
        id: "run-1",
        workItemId: "work-1",
        projectId: "portal",
        baseBranch: "master",
        testBranch: "test",
        baseSha: "c".repeat(40),
        skillBundleVersion: "skills",
        policyVersion: "policy",
        configHash: "f".repeat(64),
      });
      database.close();

      const binDir = join(workspace.root, "fake-bin");
      const fakeState = join(workspace.root, "engine");
      await installFakeEngine(binDir, "docker", fakeState);
      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FACTORY_HOME: factoryHome,
      };

      // Active run present: --yes without --force skips the database cleanup.
      const skipped = await runScript(project, ["--yes", "--engine", "docker"], env);
      expect(skipped.stderr).toContain("active run");
      let check = openFactoryDatabase(join(factoryHome, "factory.db"));
      expect((check.prepare("SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count).toBe(1);
      check.close();

      const forced = await runScript(project, ["--yes", "--force", "--engine", "docker"], env);
      expect(forced.stdout).toContain("db:portal");
      check = openFactoryDatabase(join(factoryHome, "factory.db"));
      try {
        expect((check.prepare("SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count).toBe(0);
        expect((check.prepare("SELECT COUNT(*) AS count FROM runs").get() as { count: number }).count).toBe(0);
        expect((check.prepare("SELECT COUNT(*) AS count FROM work_items").get() as { count: number }).count).toBe(0);
      } finally {
        check.close();
      }
    } finally {
      await workspace.cleanup();
    }
  });

  it("refuses non-interactive execution without --yes and leaves state untouched", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      await writeStateDir(project, derivedNames(project).container);
      const env = {
        ...process.env,
        PATH: `${process.env.PATH ?? ""}`,
        FACTORY_HOME: join(workspace.root, "factory-home"),
      };
      const failed = await runScript(project, ["--engine", "docker"], env).then(
        () => ({ code: 0, stderr: "" }),
        (error: { code?: number; stderr?: string }) => ({ code: error.code ?? 1, stderr: error.stderr ?? "" }),
      );
      expect(failed.code).not.toBe(0);
      expect(failed.stderr).toContain("Interactive terminal required");
      expect(await exists(join(project, "software-factory/runtime.env"))).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });
});
