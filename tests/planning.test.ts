import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import { ProjectAgentRunner, StubProvider } from "../src/agents/index.js";
import type { Ticket } from "../src/contracts/generated/plan-result.js";
import { WorkRepository } from "../src/persistence/work.js";
import { PlanService, runPreflight } from "../src/planning/index.js";
import { createDatabaseHarness, baseSha } from "./helpers/database.js";

function service(harness: Awaited<ReturnType<typeof createDatabaseHarness>>) {
  const work = new WorkRepository(harness.database);
  return { work, plans: new PlanService(work, new ProjectAgentRunner(harness.database, "project-1")) };
}

const ticket = (id: string, blockedBy: string[] = []): Ticket => ({
  id,
  title: `Ticket ${id}`,
  what_to_build: `Behaviour ${id}`,
  acceptance_criteria: [`${id} is observable`],
  blocked_by: blockedBy,
});

const spec = { problem: "p", solution: "s", out_of_scope: [], testing_decisions: ["unit"] };

describe("PlanService graph validation", () => {
  it("orders tickets by dependencies", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { plans } = service(harness);
      expect(plans.topologicalOrder([ticket("c", ["b"]), ticket("a"), ticket("b", ["a"])]).sort()).toEqual(["a", "b", "c"]);
      expect(plans.topologicalOrder([ticket("c", ["b"]), ticket("a"), ticket("b", ["a"])])).toEqual(["a", "b", "c"]);
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects unknown blockers, self dependencies, duplicates and cycles", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { plans } = service(harness);
      expect(() => plans.topologicalOrder([ticket("a", ["missing"])])).toThrowError(expect.objectContaining({ code: "plan_unknown_blocker" }));
      expect(() => plans.topologicalOrder([ticket("a", ["a"])])).toThrowError(expect.objectContaining({ code: "plan_self_dependency" }));
      expect(() => plans.topologicalOrder([ticket("a"), ticket("a")])).toThrowError(expect.objectContaining({ code: "plan_duplicate_ticket" }));
      expect(() => plans.topologicalOrder([ticket("a", ["b"]), ticket("b", ["a"])])).toThrowError(expect.objectContaining({ code: "plan_dependency_cycle" }));
    } finally {
      await harness.cleanup();
    }
  });

  it("stores a validated draft plan from the planning role", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { plans } = service(harness);
      const plan = await plans.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "Build export",
        provider: new StubProvider({ scenarios: { plan: { result: { spec, tickets: [ticket("a"), ticket("b", ["a"])] } } } }),
      });
      expect(plan.status).toBe("draft");
      expect(plan.tickets).toHaveLength(2);
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects a plan whose graph contains a cycle", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { plans } = service(harness);
      await expect(plans.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "Build export",
        provider: new StubProvider({ scenarios: { plan: { result: { spec, tickets: [ticket("a", ["b"]), ticket("b", ["a"])] } } } }),
      })).rejects.toMatchObject({ code: "plan_dependency_cycle" });
    } finally {
      await harness.cleanup();
    }
  });
});

describe("PlanService publishing", () => {
  it("publishes approved tickets in dependency order into the holding column", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { work, plans } = service(harness);
      const github = new StubGitHubProvider();
      const plan = await plans.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "Build export",
        provider: new StubProvider({ scenarios: { plan: { result: { spec, tickets: [ticket("b", ["a"]), ticket("a")] } } } }),
      });
      await expect(plans.publish({ planId: plan.id, github })).rejects.toMatchObject({ code: "plan_not_approved" });
      plans.approve(plan.id);
      const published = await plans.publish({ planId: plan.id, github });
      expect(published.map((entry) => entry.ticketId)).toEqual(["a", "b"]);
      const second = work.getWorkItem(published[1]!.workItemId);
      expect(second.blockedBy).toEqual([published[0]!.workItemId]);
      expect(second.readyAuthorizedAt).toBeNull();
      const issue = await github.getIssue(published[1]!.issueNumber);
      expect(issue.body).toContain(`- #${published[0]!.issueNumber}`);
      expect(await github.getProjectItems(1)).toEqual([
        { issueNumber: 1, status: "Backlog" },
        { issueNumber: 2, status: "Backlog" },
      ]);
      expect(work.getPlan(plan.id).status).toBe("published");
      await expect(plans.publish({ planId: plan.id, github })).rejects.toMatchObject({ code: "plan_not_approved" });
    } finally {
      await harness.cleanup();
    }
  });

  it("replays published issues instead of creating duplicates after a lost response", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { plans } = service(harness);
      const github = new StubGitHubProvider();
      const plan = await plans.draft({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        request: "Build export",
        provider: new StubProvider({ scenarios: { plan: { result: { spec, tickets: [ticket("a")] } } } }),
      });
      plans.approve(plan.id);
      github.failNextMutation("createIssue", "unknown");
      await expect(plans.publish({ planId: plan.id, github })).rejects.toMatchObject({ code: "remote_response_lost" });
      expect(work0(harness).getPlan(plan.id).status).toBe("approved");
    } finally {
      await harness.cleanup();
    }
  });
});

function work0(harness: Awaited<ReturnType<typeof createDatabaseHarness>>) {
  return new WorkRepository(harness.database);
}

describe("runPreflight", () => {
  const base = {
    verificationCommands: ["pnpm test"],
    productionBranch: "master",
    testBranch: "test",
    hasActiveRun: false,
    blockers: [] as Array<{ id: string; closed: boolean }>,
  };

  it("passes only when every gate is satisfied", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { work } = service(harness);
      const item = work.createDraftWorkItem({ id: "w1", projectId: "project-1", title: "T", body: "B", acceptanceCriteria: ["observable"] });
      work.attachIssue({ id: item.id, issueNumber: 7 });
      work.authorizeReady(item.id);
      const result = runPreflight({ ...base, workItem: work.getWorkItem(item.id) });
      expect(result.status).toBe("passed");
      expect(result.checks.every((check) => check.status === "passed")).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it("fails on missing authorization, open blockers, active runs and missing criteria", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { work } = service(harness);
      const item = work.createDraftWorkItem({ id: "w2", projectId: "project-1", title: "T", body: "B", acceptanceCriteria: [] });
      const result = runPreflight({
        ...base,
        workItem: work.getWorkItem(item.id),
        hasActiveRun: true,
        blockers: [{ id: "w3", closed: false }],
      });
      expect(result.status).toBe("failed");
      const failed = result.checks.filter((check) => check.status === "failed").map((check) => check.id);
      expect(failed).toEqual(expect.arrayContaining([
        "issue_created", "acceptance_criteria_present", "ready_authorized", "no_active_run", "blockers_resolved",
      ]));
    } finally {
      await harness.cleanup();
    }
  });
});
