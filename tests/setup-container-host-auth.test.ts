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

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function makeProject(root: string): Promise<string> {
  const project = join(root, "host-auth-project");
  await mkdir(project, { recursive: true });
  await execFileAsync("git", ["init", "--initial-branch=master", project]);
  await execFileAsync("git", ["-C", project, "config", "user.name", "Test"]);
  await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
  await writeFile(join(project, "README.md"), "# test\n");
  await execFileAsync("git", ["-C", project, "add", "README.md"]);
  await execFileAsync("git", ["-C", project, "commit", "-m", "init"]);
  return project;
}

async function installFakeCommand(binDir: string, name: string, script: string): Promise<void> {
  const path = join(binDir, name);
  await writeFile(path, script, { mode: 0o755 });
  await chmod(path, 0o755);
}

async function installFakeEngine(binDir: string, state: string): Promise<void> {
  const script = `#!/usr/bin/env bash
set -euo pipefail
state="${state}"
printf '%s %s\\n' "$(basename "$0")" "$*" >> "$state.log"
cmd="\${1:-}"
shift || true
if [ "$cmd" = "info" ]; then exit 0; fi
if [ "$cmd" = "run" ]; then touch "$state.container"; printf 'fake-container-id\\n'; exit 0; fi
if [ "$cmd" = "container" ] && [ "\${1:-}" = "inspect" ]; then
  [ -f "$state.container" ] && exit 0 || exit 1
fi
if [ "$cmd" = "inspect" ]; then
  format="\${2:-}"
  case "$format" in
    *software-factory.project-dir*) printf '%s\\n' "\${FAKE_PROJECT_DIR}" ;;
    *State.Running*) printf 'true\\n' ;;
    *) printf '\\n' ;;
  esac
  exit 0
fi
if [ "$cmd" = "exec" ]; then
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -i|-t|-it) shift ;;
      -w) shift 2 ;;
      *) break ;;
    esac
  done
  container="\${1:-}"
  shift || true
  full="$*"
  if [[ "$full" == "git config "* ]]; then exit 0; fi
  if [[ "$full" == *"gh auth login --with-token"* ]]; then
    cat > "$state.gh_imported"
    touch "$state.gh_auth"
    exit 0
  fi
  if [[ "$full" == "gh auth status"* ]]; then
    if [ -f "$state.gh_auth" ]; then
      echo "Logged in to github.com account host-user"
      echo "Token scopes: 'gist', 'project', 'read:org', 'repo'"
      exit 0
    fi
    exit 1
  fi
  if [[ "$full" == "opencode auth import"* ]]; then
    cat > "$state.opencode_imported"
    touch "$state.opencode_auth"
    exit 0
  fi
  if [[ "$full" == "opencode auth list"* ]]; then
    if [ -f "$state.opencode_auth" ]; then echo "OpenCode Default stored"; exit 0; fi
    exit 0
  fi
  if [[ "$full" == "test -s /state/home/"* ]]; then
    path="\${full#test -s /state/home/}"
    [ -s "\${FAKE_STATE_HOME}/$path" ] && exit 0 || exit 1
  fi
  if [[ "$full" == "claude auth status"* ]]; then
    [ -f "$state.claude_auth" ] && exit 0 || exit 1
  fi
  if [[ "$full" == *"dist/cli/main.js"* ]]; then
    if [ "\${FAKE_ONBOARD_FAIL:-0}" = "1" ]; then exit 1; fi
    echo '{"status":"configured","mock":true}'
    exit 0
  fi
  exit 0
fi
exit 0
`;
  await installFakeCommand(binDir, "docker", script);
}

async function installFakeHostCommands(binDir: string, state: string): Promise<void> {
  await installFakeCommand(binDir, "gh", `#!/usr/bin/env bash
set -euo pipefail
state="${state}"
printf '%s %s\\n' "host-gh" "$*" >> "$state.host.log"
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "status" ]; then
  if [ "\${FAKE_HOST_GH_LOGGED_IN:-1}" != "1" ]; then
    echo "not logged in" >&2
    exit 1
  fi
  echo "Logged in to github.com account host-user"
  echo "Token scopes: \${FAKE_HOST_GH_SCOPES:-'gist', 'project', 'read:org', 'repo'}"
  exit 0
fi
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "token" ]; then
  printf '%s\\n' "\${FAKE_HOST_TOKEN:-host-secret-token}"
  exit 0
fi
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "refresh" ]; then
  printf '%s\\n' "\${FAKE_HOST_REFRESH_SCOPES:-'gist', 'project', 'read:org', 'repo'}" > "$state.host_scopes_after_refresh"
  exit 0
fi
exit 0
`);
  await installFakeCommand(binDir, "opencode", `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "list" ]; then
  if [ "\${FAKE_HOST_OPENCODE_AUTH:-0}" = "1" ]; then echo "OpenCode Default stored"; fi
  exit 0
fi
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "export" ]; then
  if [ "\${FAKE_HOST_OPENCODE_AUTH:-0}" = "1" ]; then
    printf '%s\\n' '{"opencode":{"type":"oauth","token":"opencode-secret"}}'
    exit 0
  fi
  exit 1
fi
exit 0
`);
  await installFakeCommand(binDir, "claude", `#!/usr/bin/env bash
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "status" ]; then
  if [ "\${FAKE_HOST_CLAUDE_LOGGED_IN:-0}" = "1" ]; then
    printf '{"loggedIn":true}\\n'
    exit 0
  fi
  printf '{"loggedIn":false}\\n'
  exit 1
fi
exit 0
`);
}

async function fixture(provider = "opencode") {
  const workspace = await createTestWorkspace();
  const project = await makeProject(workspace.root);
  const fakeHome = join(workspace.root, "host-home");
  const binDir = join(workspace.root, "fake-bin");
  const state = join(workspace.root, "engine-state");
  await mkdir(fakeHome, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await installFakeEngine(binDir, state);
  await installFakeHostCommands(binDir, state);
  const env = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    FAKE_PROJECT_DIR: project,
    FAKE_STATE_HOME: join(project, "software-factory/home"),
  };
  const run = (args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    execFileAsync("bash", [scriptPath, "--engine", "docker", "--provider", provider, "--yes", "--skip-build", "--skip-onboard", ...args], {
      cwd: project,
      env: { ...env, ...overrides },
    });
  return { workspace, project, fakeHome, binDir, state, env, run };
}

describe("setup-container host authentication import", () => {
  it("imports GitHub and OpenCode credentials through stdin without leaking the token", async () => {
    const f = await fixture("opencode");
    try {
      await f.run(["--use-host-auth"], { FAKE_HOST_OPENCODE_AUTH: "1", FAKE_HOST_TOKEN: "host-secret-token" });
      expect(await readFile(`${f.state}.gh_imported`, "utf8")).toBe("host-secret-token\n");
      expect(await readFile(`${f.state}.opencode_imported`, "utf8")).toContain("opencode-secret");
      const log = await readFile(`${f.state}.log`, "utf8");
      expect(log).toContain("gh auth login --with-token");
      expect(log).not.toContain("host-secret-token");
      expect(log).not.toContain("opencode-secret");
      expect(await exists(join(f.project, "software-factory/home/.config/gh"))).toBe(false);
      expect(await exists(`${f.state}.gh_auth`)).toBe(true);
      expect(await exists(`${f.state}.opencode_auth`)).toBe(true);
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("does not import host credentials when --no-host-auth is passed", async () => {
    const f = await fixture("opencode");
    try {
      const result = await f.run(["--no-host-auth"], { FAKE_HOST_OPENCODE_AUTH: "1" });
      expect(result.stderr).not.toContain("Imported host");
      expect(await exists(`${f.state}.gh_imported`)).toBe(false);
      expect(await exists(`${f.state}.opencode_imported`)).toBe(false);
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("imports host GitHub auth under --yes by default in auto mode when available", async () => {
    const f = await fixture("opencode");
    try {
      await f.run([], { FAKE_HOST_OPENCODE_AUTH: "1" });
      expect(await readFile(`${f.state}.gh_imported`, "utf8")).toBe("host-secret-token\n");
      expect(await exists(`${f.state}.opencode_imported`)).toBe(true);
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("does not require host auth with --no-login and keeps container state untouched", async () => {
    const f = await fixture("opencode");
    try {
      await f.run(["--no-login"], { FAKE_HOST_OPENCODE_AUTH: "1" });
      expect(await exists(`${f.state}.gh_imported`)).toBe(false);
      expect(await exists(`${f.state}.opencode_imported`)).toBe(false);
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("skips import when the host GitHub token lacks the project scope", async () => {
    const f = await fixture("opencode");
    try {
      const result = await f.run(["--use-host-auth"], {
        FAKE_HOST_OPENCODE_AUTH: "0",
        FAKE_HOST_GH_SCOPES: "'gist', 'repo'",
      });
      expect(result.stderr).toContain("lacks the 'project' scope");
      expect(await exists(`${f.state}.gh_imported`)).toBe(false);
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("keeps existing container auth unless --use-host-auth forces import", async () => {
    const f = await fixture("opencode");
    try {
      await f.run(["--use-host-auth"], { FAKE_HOST_OPENCODE_AUTH: "1" });
      // Re-run: container is now authenticated and auto import must not overwrite it.
      await f.run([], { FAKE_HOST_OPENCODE_AUTH: "1", FAKE_HOST_TOKEN: "new-token" });
      expect(await readFile(`${f.state}.gh_imported`, "utf8")).toBe("host-secret-token\n");
      // Explicit --use-host-auth forces the refresh.
      await f.run(["--use-host-auth"], { FAKE_HOST_OPENCODE_AUTH: "1", FAKE_HOST_TOKEN: "new-token" });
      expect(await readFile(`${f.state}.gh_imported`, "utf8")).toBe("new-token\n");
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("copies Codex auth/config into the project state with 600 permissions", async () => {
    const f = await fixture("codex");
    try {
      await mkdir(join(f.fakeHome, ".codex"), { recursive: true });
      await writeFile(join(f.fakeHome, ".codex/auth.json"), '{"token":"codex-secret"}\n');
      await writeFile(join(f.fakeHome, ".codex/config.toml"), 'model = "test"\n');
      await f.run(["--use-host-auth"], { FAKE_HOST_GH_LOGGED_IN: "0" });
      const authPath = join(f.project, "software-factory/home/.codex/auth.json");
      const configPath = join(f.project, "software-factory/home/.codex/config.toml");
      expect(await readFile(authPath, "utf8")).toContain("codex-secret");
      expect(await readFile(configPath, "utf8")).toContain('model = "test"');
      expect((await stat(authPath)).mode & 0o777).toBe(0o600);
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("does not touch .gitignore before onboard succeeds; --skip-onboard still writes it", async () => {
    const f = await fixture("opencode");
    try {
      const failed = await execFileAsync("bash", [
        scriptPath, "--engine", "docker", "--provider", "opencode", "--yes", "--skip-build", "--no-login",
      ], {
        cwd: f.project,
        env: { ...f.env, FAKE_ONBOARD_FAIL: "1" },
      }).then(() => ({ code: 0 }), (error: { code?: number }) => ({ code: error.code ?? 1 }));
      expect(failed.code).not.toBe(0);
      expect(await exists(join(f.project, ".gitignore"))).toBe(false);

      await f.run(["--no-login"]);
      const gitignore = await readFile(join(f.project, ".gitignore"), "utf8");
      expect(gitignore).toContain("/software-factory/");
      expect(gitignore).toContain(".factory/local.json");
    } finally {
      await f.workspace.cleanup();
    }
  });

  it("prints a helpful fallback when the host auth is absent", async () => {
    const f = await fixture("opencode");
    try {
      const result = await f.run(["--use-host-auth"], {
        FAKE_HOST_GH_LOGGED_IN: "0",
        FAKE_HOST_OPENCODE_AUTH: "0",
      });
      expect(result.stderr).toContain("cannot import host GitHub authentication");
      expect(result.stderr).toContain("Host OpenCode has no stored credentials");
      expect(await exists(`${f.state}.gh_imported`)).toBe(false);
    } finally {
      await f.workspace.cleanup();
    }
  });
});
