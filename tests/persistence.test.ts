import { describe, expect, it } from "vitest";
import { openFactoryDatabase } from "../src/persistence/database.js";
import { createDatabaseHarness, baseSha } from "./helpers/database.js";

describe("SQLite persistence", () => {
  it("creates the schema, migration record and required PRAGMAs", async () => {
    const harness = await createDatabaseHarness();
    try {
      const tables = harness.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      for (const table of ["projects", "work_items", "runs", "attempts", "approvals", "evidence", "findings", "remote_operations", "run_events"]) {
        expect(tables.some((entry) => entry.name === table)).toBe(true);
      }
      expect(harness.database.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(harness.database.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toMatchObject({ count: 4 });
    } finally {
      await harness.cleanup();
    }
  });

  it("persists a run after closing and reopening the database", async () => {
    const harness = await createDatabaseHarness();
    const path = `${harness.workspace.factoryHome}/factory.db`;
    harness.database.close();
    const reopened = openFactoryDatabase(path);
    try {
      expect(reopened.prepare("SELECT state, base_sha FROM runs WHERE id = 'run-1'").get()).toMatchObject({ state: "preflight", base_sha: baseSha });
    } finally {
      reopened.close();
      await harness.workspace.cleanup();
    }
  });

  it("allows only one active run per work item", async () => {
    const harness = await createDatabaseHarness();
    try {
      expect(() => harness.repository.createRun({
        id: "run-2",
        workItemId: "work-1",
        projectId: "project-1",
        baseBranch: "master",
        testBranch: "test",
        baseSha,
        skillBundleVersion: "skills-1",
        policyVersion: "policy-1",
        configHash: "f".repeat(64),
      })).toThrow();
      expect(harness.repository.getActiveRun("work-1")?.id).toBe("run-1");
    } finally {
      await harness.cleanup();
    }
  });

  it("persists attempts and releases the active attempt", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.repository.createAttempt({
        id: "attempt-1",
        runId: "run-1",
        role: "build",
        ordinal: 1,
        provider: "stub",
        model: "stub-model",
        skillVersions: { build: "1.0.0" },
        input: {},
      });
      harness.repository.startAttempt("run-1", "attempt-1");
      expect(harness.repository.getRun("run-1").activeAttemptId).toBe("attempt-1");
      harness.repository.completeAttempt({ runId: "run-1", attemptId: "attempt-1", status: "succeeded", output: { ok: true } });
      expect(harness.repository.getRun("run-1").activeAttemptId).toBeNull();
      expect(harness.database.prepare("SELECT status, output_json FROM attempts WHERE id = 'attempt-1'").get()).toMatchObject({ status: "succeeded" });
    } finally {
      await harness.cleanup();
    }
  });
});
