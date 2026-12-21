import { openFactoryDatabase } from "../src/persistence/database.js";
import { describe, expect, it } from "vitest";
import { CRITERION, conformingFactoryBehaviours, createFactoryHarness } from "./helpers/factory.js";

describe("hardening", () => {
  it("resumes after a restart without duplicating attempts or changing the run contract", async () => {
    const harness = await createFactoryHarness({ behaviours: conformingFactoryBehaviours(), maxSteps: 1 });
    try {
      const first = await harness.connect();
      const partial = await first.orchestrator.advance(harness.runId);
      expect(partial.steps).toEqual(["build"]);
      const before = first.repository.getRun(harness.runId);

      const restarted = await harness.connect(openFactoryDatabase(harness.dbPath), { maxSteps: 20 });
      const result = await restarted.orchestrator.advance(harness.runId);
      expect(result).toMatchObject({ state: "local_approval", stop: "human_gate" });

      const counts = harness.database.database
        .prepare("SELECT role, COUNT(*) AS count FROM attempts WHERE run_id = ? GROUP BY role ORDER BY role")
        .all(harness.runId) as Array<{ role: string; count: number }>;
      expect(counts).toEqual([
        { role: "build", count: 1 },
        { role: "qa", count: 1 },
        { role: "review", count: 1 },
        { role: "security_review", count: 1 },
      ]);
      const after = restarted.repository.getRun(harness.runId);
      expect(after.configHash).toBe(before.configHash);
      expect(after.skillBundleVersion).toBe(before.skillBundleVersion);
      expect(after.policyVersion).toBe(before.policyVersion);
    } finally {
      await harness.close();
    }
  });

  it("stops while paused and continues after resume", async () => {
    const harness = await createFactoryHarness({ behaviours: conformingFactoryBehaviours() });
    try {
      const wired = await harness.connect();
      wired.workflow.pause(harness.runId, "test");
      const paused = await wired.orchestrator.advance(harness.runId);
      expect(paused).toMatchObject({ state: "paused", stop: "waiting" });
      expect(paused.steps).toEqual([]);
      wired.workflow.resume(harness.runId);
      expect((await wired.orchestrator.advance(harness.runId)).state).toBe("local_approval");
    } finally {
      await harness.close();
    }
  });

  it("invalidates earlier evidence when the HEAD changes", async () => {
    const harness = await createFactoryHarness({ behaviours: conformingFactoryBehaviours(), maxSteps: 1 });
    try {
      const wired = await harness.connect();
      await wired.orchestrator.advance(harness.runId);
      const oldHead = wired.repository.getRun(harness.runId).headSha!;
      wired.workflow.registerHeadChange(harness.runId, "b".repeat(40));
      expect(wired.repository.getRun(harness.runId)).toMatchObject({ state: "qa", headSha: "b".repeat(40) });
      expect(() => wired.repository.recordEvidence({
        id: "evidence-old",
        runId: harness.runId,
        type: "test_log",
        uri: "file:///tmp/log",
        sha256: "a".repeat(64),
        headSha: oldHead,
        mediaType: "text/plain",
        privacy: "local",
        metadata: {},
      })).toThrowError(expect.objectContaining({ code: "evidence_head_mismatch" }));
    } finally {
      await harness.close();
    }
  });

  it("never retries a remote operation whose outcome is unknown", async () => {
    const harness = await createFactoryHarness({ behaviours: conformingFactoryBehaviours(), mode: "pull_request", autoMerge: false });
    try {
      const wired = await harness.connect();
      await wired.orchestrator.advance(harness.runId);
      wired.orchestrator.approveLocal({ runId: harness.runId, actorId: "user-1", approvalId: "approval-local" });
      wired.github.failNextMutation("createPullRequest", "unknown");
      const failed = await wired.orchestrator.advance(harness.runId);
      expect(failed.stop).toBe("failed");
      expect(failed.detail).toContain("remote_response_lost");
      const again = await wired.orchestrator.advance(harness.runId);
      expect(again.detail).toContain("remote_operation_unknown");
      expect(wired.github.calls.filter((call) => call.method === "createPullRequest")).toHaveLength(1);
      expect(wired.repository.getRun(harness.runId).state).toBe("test_integration");
    } finally {
      await harness.close();
    }
  });

  it("never merges the production pull request", async () => {
    const harness = await createFactoryHarness({ behaviours: conformingFactoryBehaviours() });
    try {
      const wired = await harness.connect();
      await wired.orchestrator.advance(harness.runId);
      wired.orchestrator.approveLocal({ runId: harness.runId, actorId: "user-1", approvalId: "approval-local" });
      const waiting = await wired.orchestrator.advance(harness.runId);
      expect(waiting).toMatchObject({ state: "awaiting_master_merge", stop: "human_gate" });
      const run = wired.repository.getRun(harness.runId);
      const pullRequest = await wired.github.getPullRequest(run.masterPrNumber!);
      expect(pullRequest).toMatchObject({ baseRefName: "master", state: "OPEN" });
      for (let round = 0; round < 2; round += 1) {
        const repeated = await wired.orchestrator.advance(harness.runId);
        expect(repeated).toMatchObject({ state: "awaiting_master_merge", stop: "human_gate" });
        expect(repeated.steps).toEqual([]);
      }
      await expect(wired.github.mergeTestPullRequest(run.masterPrNumber!, {
        run_id: harness.runId,
        idempotency_key: "manual-merge",
        request_hash: "a".repeat(64),
      })).rejects.toMatchObject({ code: "master_merge_forbidden" });
      expect(wired.github.calls.some((call) => call.method === "mergeTestPullRequest")).toBe(false);
      expect(wired.repository.getRun(harness.runId).completedAt).toBeNull();
      expect(CRITERION).toContain("CSV");
    } finally {
      await harness.close();
    }
  });
});
