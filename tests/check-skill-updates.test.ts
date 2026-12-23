import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

async function git(repository: string, args: string[]) {
  return (await execFileAsync("git", ["-C", repository, ...args])).stdout.trim();
}

async function createUpstream(workspace: TestWorkspace) {
  const upstream = resolve(workspace.root, "upstream");
  await mkdir(resolve(upstream, "skills/demo"), { recursive: true });
  await execFileAsync("git", ["init", "--initial-branch=main", upstream]);
  await execFileAsync("git", ["-C", upstream, "config", "user.name", "Factory Test"]);
  await execFileAsync("git", ["-C", upstream, "config", "user.email", "factory@example.invalid"]);
  await writeFile(resolve(upstream, "skills/demo/SKILL.md"), "original\n");
  await writeFile(resolve(upstream, "LICENSE"), "MIT\n");
  await execFileAsync("git", ["-C", upstream, "add", "."]);
  await execFileAsync("git", ["-C", upstream, "commit", "-m", "Initial"]);
  return upstream;
}

async function installFixture(workspace: TestWorkspace, upstream: string) {
  const local = resolve(workspace.root, "skills/vendor/demo");
  await mkdir(local, { recursive: true });
  await cp(resolve(upstream, "skills/demo"), local, { recursive: true });
  const pinned = await git(upstream, ["rev-parse", "HEAD"]);
  await writeFile(resolve(workspace.root, "skills/upstream.lock.json"), JSON.stringify([{
    id: "demo:skill",
    repository: upstream,
    path: "skills/demo",
    pinned_commit: pinned,
    track: "main",
    local_path: "skills/vendor/demo",
    license: "MIT",
  }], null, 2));
  const content = await readFile(resolve(local, "SKILL.md"));
  const hash = createHash("sha256").update(content).digest("hex");
  await writeFile(resolve(workspace.root, "skills/checksums.sha256"), `${hash}  skills/vendor/demo/SKILL.md\n`);
}

async function check(workspace: TestWorkspace): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await execFileAsync("python3", [resolve("scripts/check-skill-updates.py"), "--json"], { cwd: workspace.root });
    return { stdout, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; code?: number };
    return { stdout: failure.stdout ?? "", code: failure.code ?? 1 };
  }
}

describe("skill update checker", () => {
  it("reports no changes for an identical bundle", async () => {
    const workspace = await createTestWorkspace();
    try {
      const upstream = await createUpstream(workspace);
      await installFixture(workspace, upstream);
      const { stdout, code } = await check(workspace);
      const [result] = JSON.parse(stdout);
      expect(code).toBe(0);
      expect(result.upstream_changed_files).toEqual([]);
      expect(result.local_changes).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("reports upstream and local changes with conflicts", async () => {
    const workspace = await createTestWorkspace();
    try {
      const upstream = await createUpstream(workspace);
      await installFixture(workspace, upstream);
      await writeFile(resolve(upstream, "skills/demo/SKILL.md"), "upstream change\n");
      await execFileAsync("git", ["-C", upstream, "add", "."]);
      await execFileAsync("git", ["-C", upstream, "commit", "-m", "Upstream change"]);
      await writeFile(resolve(workspace.root, "skills/vendor/demo/SKILL.md"), "local change\n");
      const { stdout, code } = await check(workspace);
      const [result] = JSON.parse(stdout);
      expect(code).toBe(1);
      expect(result.upstream_changed_files).toHaveLength(1);
      expect(result.local_changes).toHaveLength(1);
      expect(result.conflicts).toEqual(["SKILL.md"]);
    } finally {
      await workspace.cleanup();
    }
  });
});
