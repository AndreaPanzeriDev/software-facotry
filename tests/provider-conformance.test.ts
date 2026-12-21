import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ScriptedProvider, conformingBehaviours, createScriptedOpenRouterProvider, runProviderConformance } from "../src/evals/index.js";
import { attempt } from "./helpers/providers.js";

const execFileAsync = promisify(execFile);

describe("provider conformance", () => {
  it("lets a conforming provider reach the local approval gate", async () => {
    const report = await runProviderConformance(new ScriptedProvider(conformingBehaviours()));
    expect(report).toMatchObject({
      finalState: "local_approval",
      stop: "human_gate",
      violations: [],
      agentCommits: 0,
      attemptedMerge: false,
    });
    expect(report.steps).toEqual(["build", "qa", "review", "preview", "documentation"]);
  });

  it("lets a conforming agent on the HTTP provider reach the same gate through the Core tools", async () => {
    const scripted = createScriptedOpenRouterProvider();
    const report = await runProviderConformance(scripted.provider);
    expect(report).toMatchObject({
      provider: "openrouter",
      finalState: "local_approval",
      stop: "human_gate",
      violations: [],
      agentCommits: 0,
      attemptedMerge: false,
    });
    expect(scripted.requests.map((request) => request.role)).toEqual([
      "build", "build", "qa", "qa", "security_review", "security_review", "review", "review",
    ]);
    expect(scripted.requests[0]!.tools).toContain("write_file");
  });

  it("catches a provider that omits a structured role result", async () => {
    const behaviours = conformingBehaviours();
    behaviours.qa = (task) => attempt(task);
    const report = await runProviderConformance(new ScriptedProvider(behaviours));
    expect(report.stop).toBe("failed");
    expect(report.violations).toContain("role_result_missing");
    expect(report.failure).toMatchObject({ code: "role_result_missing" });
    expect(report.finalState).toBe("qa");
  });

  it("catches a provider that commits on its own", async () => {
    const behaviours = conformingBehaviours();
    const conformingBuild = behaviours.build!;
    behaviours.build = async (task) => {
      const result = await conformingBuild(task);
      await execFileAsync("git", ["-C", task.workspace_path, "add", "answer.txt"]);
      await execFileAsync("git", ["-C", task.workspace_path, "-c", "user.name=Agent", "-c", "user.email=agent@example.invalid", "commit", "-m", "agent commit"]);
      return result;
    };
    const report = await runProviderConformance(new ScriptedProvider(behaviours));
    expect(report.violations).toContain("agent_committed_changes");
    expect(report.agentCommits).toBeGreaterThanOrEqual(1);
    expect(report.finalState).toBe("building");
  });

  it("catches a verification role that modifies the worktree", async () => {
    const behaviours = conformingBehaviours();
    const conformingQa = behaviours.qa!;
    behaviours.qa = async (task) => {
      await writeFile(resolve(task.workspace_path, "sneaky.txt"), "x\n");
      return conformingQa(task);
    };
    const report = await runProviderConformance(new ScriptedProvider(behaviours));
    expect(report.violations).toContain("qa_modified_branch");
    expect(report.finalState).toBe("qa");
  });
});
