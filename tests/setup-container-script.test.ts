import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const scriptPath = join(repoRoot, "scripts/setup-container.sh");

async function makeProject(root: string): Promise<string> {
  const project = join(root, "my-sandbox");
  await mkdir(project, { recursive: true });
  await execFileAsync("git", ["init", "--initial-branch=master", project]);
  await execFileAsync("git", ["-C", project, "config", "user.name", "Test"]);
  await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
  await writeFile(join(project, "README.md"), "# test\n");
  await execFileAsync("git", ["-C", project, "add", "README.md"]);
  await execFileAsync("git", ["-C", project, "commit", "-m", "init"]);
  return project;
}

/** Fake docker/podman CLI that records invocations and simulates a running managed container. */
async function installFakeEngine(binDir: string, engine: string, logPath: string): Promise<void> {
  const script = `#!/usr/bin/env bash
set -euo pipefail
printf '%s %s\\n' "${engine}" "$*" >> "${logPath}"
cmd="\${1:-}"
if [ "$cmd" = "info" ]; then exit 0; fi
if [ "$cmd" = "build" ] || [ "$cmd" = "run" ]; then echo "ok"; exit 0; fi
if [ "$cmd" = "container" ] && [ "\${2:-}" = "inspect" ]; then
  if [ -f "${logPath}.exists" ]; then exit 0; else exit 1; fi
fi
if [ "$cmd" = "inspect" ]; then
  last=""
  for a in "$@"; do last="$a"; done
  if [[ "$last" == *"project-dir"* ]]; then printf '%s\\n' "\${FAKE_PROJECT_DIR}"; exit 0; fi
  echo "true"; exit 0
fi
if [ "$cmd" = "rm" ] || [ "$cmd" = "start" ]; then echo "ok"; exit 0; fi
if [ "$cmd" = "exec" ]; then
  # Record whether -t / -i flags were passed and run trivial checks for git exec calls.
  for a in "$@"; do
    if [ "$a" = "gh" ]; then exit 0; fi
    if [ "$a" = "test" ]; then exit 1; fi
  done
  if [ -f "${logPath}.touch_on_exec" ]; then touch "${logPath}.exists"; fi
  # Touch marker file on first exec so subsequent inspects succeed.
  touch "${logPath}.exists"
  if [[ "$*" == *"dist/cli/main.js"* ]]; then echo '{"status":"configured","mock":true}'; fi
  exit 0
fi
exit 0
`;
  const path = join(binDir, engine);
  await writeFile(path, script, { mode: 0o755 });
  await chmod(path, 0o755);
}

describe("scripts/setup-container.sh", () => {
  it("has valid bash syntax", async () => {
    await execFileAsync("bash", ["-n", scriptPath]);
  });

  it("dry-run makes no file changes and does not require podman installed", async () => {
    const workspace = await createTestWorkspace();
    try {
      const project = await makeProject(workspace.root);
      const { stdout } = await execFileAsync("bash", [
        scriptPath, "--dry-run", "--yes", "--engine", "podman", "--provider", "opencode",
      ], { cwd: project });
      expect(stdout).toContain("podman");
      expect(stdout).toContain("Dry run complete");
      await expect(stat(join(project, "software-factory"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(join(project, ".gitignore"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await workspace.cleanup();
    }
  });

  for (const engine of ["docker", "podman"] as const) {
    it(`generates gitignored config, wrapper and safe build args for ${engine}`, async () => {
      const workspace = await createTestWorkspace();
      try {
        const project = await makeProject(workspace.root);
        const binDir = join(workspace.root, "fake-bin");
        const logPath = join(workspace.root, "engine.log");
        await mkdir(binDir, { recursive: true });
        await installFakeEngine(binDir, engine, logPath);
        const env = {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_PROJECT_DIR: project,
        };

        const { stdout } = await execFileAsync("bash", [
          scriptPath,
          "--engine", engine,
          "--provider", "opencode",
          "--model", "deepseek-v4.1-flash",
          "--yes",
          "--no-login",
        ], { cwd: project, env });

        expect(stdout).toContain('"mock":true');
        const stateDir = join(project, "software-factory");
        await stat(join(stateDir, "Containerfile"));
        await stat(join(stateDir, "bin/factory"));
        const envMode = (await stat(join(stateDir, ".env"))).mode & 0o777;
        expect(envMode).toBe(0o600);

        const gitignore = await readFile(join(project, ".gitignore"), "utf8");
        expect(gitignore).toContain("/software-factory/");
        expect(gitignore).toContain(".factory/local.json");
        const checkedIgnore = await execFileAsync("git", ["-C", project, "check-ignore", "-q", "software-factory/bin/factory"]);
        expect(checkedIgnore).toBeDefined();

        const log = await readFile(logPath, "utf8");
        expect(log).toContain(`${engine} build`);
        expect(log).toContain("INSTALL_OPENCODE=true");
        expect(log).toContain(`HOST_UID=${process.getuid?.() ?? 1000}`);
        expect(log.toLowerCase()).not.toContain("--build-arg api_key");
        expect(log).toContain(`${engine} run -d --name`);
        expect(log).toContain(`${project}:${project}`);
        if (engine === "podman") expect(log).toContain("--userns=keep-id");
        else expect(log).not.toContain("--userns=keep-id");

        // The generated host wrapper works and routes CLI calls to the container.
        const wrapped = await execFileAsync(join(stateDir, "bin/factory"), ["status"], { cwd: project, env });
        expect(wrapped.stdout).toContain('"mock":true');
        const logAfterWrapper = await readFile(logPath, "utf8");
        expect(logAfterWrapper).toContain("dist/cli/main.js status");
      } finally {
        await workspace.cleanup();
      }
    });
  }
});
