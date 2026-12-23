import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { ensureFactoryHome } from "../../src/paths.js";

const execFileAsync = promisify(execFile);

export interface TestWorkspace {
  root: string;
  factoryHome: string;
  cleanup(): Promise<void>;
}

export async function createTestWorkspace(): Promise<TestWorkspace> {
  const root = await mkdtemp(join(tmpdir(), "software-factory-test-"));
  const factoryHome = resolve(root, "factory-home");
  await ensureFactoryHome({ FACTORY_HOME: factoryHome });
  return {
    root,
    factoryHome,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export async function createTestRepository(workspace: TestWorkspace): Promise<string> {
  const repository = resolve(workspace.root, "repository");
  const remote = resolve(workspace.root, "remote.git");
  await mkdir(repository, { recursive: true });

  await execFileAsync("git", ["init", "--initial-branch=master", repository]);
  await execFileAsync("git", ["-C", repository, "config", "user.name", "Factory Test"]);
  await execFileAsync("git", ["-C", repository, "config", "user.email", "factory@example.invalid"]);
  await writeFile(resolve(repository, "README.md"), "# Disposable test repository\n");
  await execFileAsync("git", ["-C", repository, "add", "--", "README.md"]);
  await execFileAsync("git", ["-C", repository, "commit", "-m", "Initial commit"]);
  await execFileAsync("git", ["init", "--bare", remote]);
  await execFileAsync("git", ["-C", repository, "remote", "add", "origin", remote]);
  await execFileAsync("git", ["-C", repository, "push", "--quiet", "-u", "origin", "master"]);
  return repository;
}
