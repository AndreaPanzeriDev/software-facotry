import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

describe("generated contract types", () => {
  it("are up to date with the canonical JSON Schemas", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["scripts/generate-types.ts", "--check"]);
    expect(stdout + stderr).not.toContain("Outdated generated types");
  });
});
