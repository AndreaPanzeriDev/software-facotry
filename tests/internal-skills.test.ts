import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { SkillRegistry } from "../src/skills/registry.js";

const execFileAsync = promisify(execFile);

describe("internal skill bundle", () => {
  it("keeps the internal lock in sync with the skill files", async () => {
    const { stdout } = await execFileAsync(process.execPath, ["scripts/internal-skills.mjs", "--check"]);
    expect(stdout).toContain("Internal skill lock is current");
  });

  it("exposes versioned internal skills by role", () => {
    const registry = SkillRegistry.load();
    const roles = registry.list().map((skill) => skill.role);
    expect(roles).toEqual(expect.arrayContaining(["intake", "plan", "docs_research"]));
    expect(registry.versions()).toMatchObject({ intake: "1.0.0", plan: "1.0.0", docs_research: "1.0.0" });
    expect(registry.prompt("factory-intake")).toContain("ready_for_approval");
    expect(registry.get("factory-docs-research").path).toBe("skills/factory-docs-research/SKILL.md");
  });

  it("fails for an unknown internal skill", () => {
    expect(() => SkillRegistry.load().get("factory-missing")).toThrowError(expect.objectContaining({ code: "skill_not_found" }));
  });
});
