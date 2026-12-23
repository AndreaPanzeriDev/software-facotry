import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

describe("disposable repository harness", () => {
  it("creates an independent repository and bare remote", async () => {
    const workspace = await createTestWorkspace();
    try {
      const repository = await createTestRepository(workspace);
      const [{ stdout: branch }, { stdout: origin }] = await Promise.all([
        execFileAsync("git", ["-C", repository, "branch", "--show-current"]),
        execFileAsync("git", ["-C", repository, "remote", "get-url", "origin"]),
      ]);
      expect(branch.trim()).toBe("master");
      expect(origin.trim()).toBe(`${workspace.root}/remote.git`);
    } finally {
      await workspace.cleanup();
    }
  });
});
