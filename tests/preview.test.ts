import { describe, expect, it } from "vitest";
import { ManualEnvironment } from "../src/environments/manual-environment.js";
import { PreviewService } from "../src/environments/preview-service.js";
import { HumanGateService } from "../src/environments/human-gate-service.js";
import { advanceToLocalApproval, advanceToPreview, createDatabaseHarness, headSha, type DatabaseHarness } from "./helpers/database.js";

function services(harness: DatabaseHarness, healthy = true) {
  const environment = new ManualEnvironment({
    url: "http://portal.localhost",
    healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
    fetch: async () => new Response(null, { status: healthy ? 200 : 503 }),
  });
  const previews = new PreviewService(harness.repository, harness.workflow, environment);
  const gates = new HumanGateService(harness.repository, harness.workflow, previews);
  return { environment, previews, gates };
}

describe("manual preview and human gates", () => {
  it("waits for the user without owning or starting processes", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { previews } = services(harness);
      const preview = await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree", reuseRunning: false, startIfNeeded: true });
      expect(preview.status).toBe("waiting_user");
      expect(preview.ownedProcesses).toEqual([]);
      expect(preview.instructions.join("\n")).toContain("existing local environment");
      expect((await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree" })).previewId).toBe(preview.previewId);
    } finally {
      await harness.cleanup();
    }
  });

  it("uses an already running environment and records evidence on confirmation", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { previews } = services(harness);
      const preview = await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree", reuseRunning: true });
      expect(preview.status).toBe("ready");
      await previews.confirmReady("run-1", headSha);
      expect(harness.workflow.getRun("run-1").state).toBe("documentation");
      expect(harness.database.prepare("SELECT type, privacy, head_sha FROM evidence").get())
        .toMatchObject({ type: "report", privacy: "local", head_sha: headSha });
    } finally {
      await harness.cleanup();
    }
  });

  it("is idempotent when confirming an already confirmed preview", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { previews } = services(harness);
      await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree" });
      await previews.confirmReady("run-1", headSha);
      await previews.confirmReady("run-1", headSha);
      expect(harness.workflow.getRun("run-1").state).toBe("documentation");
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM evidence").get()).toMatchObject({ count: 1 });
    } finally {
      await harness.cleanup();
    }
  });

  it("does not advance when the healthcheck fails", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { previews } = services(harness, false);
      await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree" });
      await expect(previews.confirmReady("run-1", headSha)).rejects.toMatchObject({ code: "preview_not_ready" });
      expect(harness.workflow.getRun("run-1").state).toBe("preview");
    } finally {
      await harness.cleanup();
    }
  });

  it("creates a separate preview for a new HEAD", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { previews } = services(harness);
      const first = await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree" });
      const nextHead = "b".repeat(40);
      harness.workflow.registerHeadChange("run-1", nextHead);
      harness.workflow.dispatch("QA_PASSED", "run-1", { headSha: nextHead });
      harness.workflow.dispatch("REVIEW_PASSED", "run-1", { headSha: nextHead });
      const second = await previews.prepare({ runId: "run-1", headSha: nextHead, worktreePath: "/tmp/worktree" });
      expect(second.previewId).not.toBe(first.previewId);
    } finally {
      await harness.cleanup();
    }
  });

  it("reconfirms the preview at local approval without changing the state", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      const { previews, gates } = services(harness);
      await previews.confirmAtApproval({ runId: "run-1", headSha, worktreePath: "/tmp/worktree", reuseRunning: true });
      expect(harness.workflow.getRun("run-1").state).toBe("local_approval");
      expect(harness.database.prepare("SELECT head_sha, metadata_json FROM evidence WHERE id = ?").get(`evidence-preview-run-1-${headSha.slice(0, 12)}`))
        .toMatchObject({ head_sha: headSha });
      gates.approveLocal({ runId: "run-1", headSha, approvalId: "approval-1", actorId: "user-1" });
      expect(harness.workflow.getRun("run-1").state).toBe("test_integration");
    } finally {
      await harness.cleanup();
    }
  });

  it("refuses to reconfirm when the preview healthcheck fails or the state is wrong", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      const unhealthy = services(harness, false);
      await expect(unhealthy.previews.confirmAtApproval({ runId: "run-1", headSha, worktreePath: "/tmp/worktree", reuseRunning: true }))
        .rejects.toMatchObject({ code: "preview_not_ready" });
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM evidence").get()).toMatchObject({ count: 0 });

      const wrongState = await createDatabaseHarness();
      try {
        advanceToPreview(wrongState.workflow);
        const { previews } = services(wrongState);
        await expect(previews.confirmAtApproval({ runId: "run-1", headSha, worktreePath: "/tmp/worktree", reuseRunning: true }))
          .rejects.toMatchObject({ code: "invalid_preview_state" });
      } finally {
        await wrongState.cleanup();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects local approval without a ready preview", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      const { gates } = services(harness);
      expect(() => gates.approveLocal({ runId: "run-1", headSha, approvalId: "approval-1", actorId: "user-1" }))
        .toThrowError(expect.objectContaining({ code: "preview_not_ready" }));
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM approvals").get()).toMatchObject({ count: 0 });
    } finally {
      await harness.cleanup();
    }
  });

  it("allows a human to approve after a ready preview and documentation review", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { previews, gates } = services(harness);
      await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree" });
      await previews.confirmReady("run-1", headSha);
      harness.workflow.dispatch("DOCS_REVIEW_PASSED", "run-1", { headSha });
      gates.approveLocal({ runId: "run-1", headSha, approvalId: "approval-1", actorId: "user-1" });
      expect(harness.workflow.getRun("run-1").state).toBe("test_integration");
    } finally {
      await harness.cleanup();
    }
  });

  it("records local rejection and returns to build", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      const { gates } = services(harness);
      gates.rejectLocal({ runId: "run-1", headSha, approvalId: "approval-1", actorId: "user-1", feedback: "Change the layout" });
      expect(harness.workflow.getRun("run-1").state).toBe("building");
      expect(harness.database.prepare("SELECT decision, feedback FROM approvals").get())
        .toMatchObject({ decision: "rejected", feedback: "Change the layout" });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects approval when HEAD changed", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToLocalApproval(harness.workflow);
      const { gates } = services(harness);
      expect(() => gates.approveLocal({ runId: "run-1", headSha: "b".repeat(40), approvalId: "approval-1", actorId: "user-1" }))
        .toThrowError(expect.objectContaining({ code: "head_mismatch" }));
    } finally {
      await harness.cleanup();
    }
  });

  it("cleans up only the preview record, never external processes", async () => {
    const harness = await createDatabaseHarness();
    try {
      advanceToPreview(harness.workflow);
      const { environment, previews } = services(harness);
      const preview = await previews.prepare({ runId: "run-1", headSha, worktreePath: "/tmp/worktree" });
      await previews.cleanup("run-1", headSha);
      await expect(environment.status(preview.previewId)).rejects.toMatchObject({ code: "preview_not_found" });
    } finally {
      await harness.cleanup();
    }
  });
});
