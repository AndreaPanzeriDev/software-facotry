import { describe, expect, it } from "vitest";
import { advanceToAwaitingMasterMerge, advanceToLocalApproval, createDatabaseHarness, headSha, masterMergeSha, testMergeSha } from "./helpers/database.js";

describe("workflow state machine", () => {
  it("walks the complete path only after every gate", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      expect(harness.workflow.getRun("run-1").state).toBe("local_approval");
      harness.workflow.dispatch("LOCAL_APPROVED", "run-1", { approvalId: "approval-local", actorId: "user-1", actorType: "user", headSha });
      expect(harness.workflow.getRun("run-1").state).toBe("test_integration");
      harness.workflow.dispatch("TEST_INTEGRATED", "run-1", { testMergeSha, verifiedRemote: true });
      harness.workflow.dispatch("TEST_PASSED", "run-1", { verificationPassed: true });
      harness.workflow.dispatch("MASTER_PR_READY", "run-1", { prNumber: 7, prUrl: "https://github.com/example-org/portal/pull/7" });
      harness.workflow.dispatch("MASTER_MERGED", "run-1", {
        approvalId: "approval-master",
        actorId: "user-1",
        actorType: "github",
        mergeCommitSha: masterMergeSha,
        verifiedOnMaster: true,
      });
      expect(harness.workflow.getRun("run-1").state).toBe("done");
      expect(harness.workflow.getRun("run-1").completedAt).not.toBeNull();
      expect(harness.repository.getActiveRun("work-1")).toBeNull();
      const events = harness.repository.listEvents("run-1");
      expect(events[0]).toMatchObject({ event_type: "RUN_CREATED", to_state: "preflight" });
      expect(events.at(-1)).toMatchObject({ event_type: "MASTER_MERGED", from_state: "awaiting_master_merge", to_state: "done" });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects an invalid transition without changing state", async () => {
    const harness = await createDatabaseHarness();
    try {
      expect(() => harness.workflow.dispatch("QA_PASSED", "run-1", { headSha })).toThrowError(expect.objectContaining({ code: "invalid_transition" }));
      expect(harness.workflow.getRun("run-1").state).toBe("preflight");
      expect(harness.repository.listEvents("run-1")).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects local approval on a different HEAD", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      expect(() => harness.workflow.dispatch("LOCAL_APPROVED", "run-1", {
        approvalId: "approval-local",
        actorId: "user-1",
        actorType: "user",
        headSha: "b".repeat(40),
      })).toThrowError(expect.objectContaining({ code: "head_mismatch" }));
      expect(harness.workflow.getRun("run-1").state).toBe("local_approval");
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toMatchObject({ count: 0 });
    } finally {
      await harness.cleanup();
    }
  });

  it("requires a human actor for local approval", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      expect(() => harness.workflow.dispatch("LOCAL_APPROVED", "run-1", {
        approvalId: "approval-local",
        actorId: "agent-1",
        actorType: "github",
        headSha,
      })).toThrowError(expect.objectContaining({ code: "approval_actor_invalid" }));
    } finally {
      await harness.cleanup();
    }
  });

  it("does not complete without a verified master merge", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToAwaitingMasterMerge(harness.workflow);
      expect(() => harness.workflow.dispatch("MASTER_MERGED", "run-1", {
        approvalId: "approval-master",
        actorId: "user-1",
        mergeCommitSha: masterMergeSha,
        verifiedOnMaster: false,
      })).toThrowError(expect.objectContaining({ code: "master_merge_unverified" }));
      expect(harness.workflow.getRun("run-1").state).toBe("awaiting_master_merge");
    } finally {
      await harness.cleanup();
    }
  });

  it("waits for input and resumes the previous state", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.dispatch("PREFLIGHT_PASSED", "run-1");
      harness.workflow.waitForInput("run-1", "documentation_required");
      expect(harness.workflow.getRun("run-1")).toMatchObject({ state: "waiting_input", resumeState: "building" });
      harness.workflow.resolveInput("run-1");
      expect(harness.workflow.getRun("run-1").state).toBe("building");
    } finally {
      await harness.cleanup();
    }
  });

  it("pauses, blocks and resumes correctly", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.pause("run-1", "user requested");
      expect(harness.workflow.getRun("run-1")).toMatchObject({ state: "paused", resumeState: "preflight" });
      harness.workflow.resume("run-1");
      harness.workflow.block("run-1", "github unavailable");
      expect(harness.workflow.getRun("run-1")).toMatchObject({ state: "blocked", resumeState: "preflight" });
      harness.workflow.unblock("run-1");
      expect(harness.workflow.getRun("run-1").state).toBe("preflight");
    } finally {
      await harness.cleanup();
    }
  });

  it("invalidates approval when HEAD changes and preserves the previous approval as history", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      harness.workflow.dispatch("LOCAL_APPROVED", "run-1", { approvalId: "approval-local", actorId: "user-1", actorType: "user", headSha });
      harness.workflow.registerHeadChange("run-1", "b".repeat(40));
      expect(harness.workflow.getRun("run-1")).toMatchObject({ state: "qa", headSha: "b".repeat(40) });
      expect(harness.database.prepare("SELECT decision, head_sha FROM approvals WHERE id = 'approval-local'").get())
        .toMatchObject({ decision: "approved", head_sha: headSha });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects nested control states without losing the original resume state", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.dispatch("PREFLIGHT_PASSED", "run-1");
      harness.workflow.waitForInput("run-1", "documentation_required");
      expect(() => harness.workflow.pause("run-1")).toThrowError(expect.objectContaining({ code: "invalid_control_state" }));
      expect(harness.workflow.getRun("run-1")).toMatchObject({ state: "waiting_input", resumeState: "building" });
    } finally {
      await harness.cleanup();
    }
  });

  it("cancellation is terminal and does not mean done", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.cancel("run-1", "not planned");
      expect(harness.workflow.getRun("run-1").state).toBe("cancelled");
      expect(() => harness.workflow.pause("run-1")).toThrowError(expect.objectContaining({ code: "run_terminal" }));
    } finally {
      await harness.cleanup();
    }
  });
});
