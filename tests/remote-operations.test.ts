import { describe, expect, it } from "vitest";
import { createDatabaseHarness } from "./helpers/database.js";

describe("remote operations", () => {
  it("reuses an idempotent operation with identical content", async () => {
    const harness = await createDatabaseHarness();
    try {
      const input = {
        id: "operation-1",
        runId: "run-1",
        operationType: "create_pr",
        idempotencyKey: "run-1:create-pr",
        requestHash: "a".repeat(64),
      };
      const first = harness.repository.createRemoteOperation(input);
      const second = harness.repository.createRemoteOperation({ ...input, id: "operation-2" });
      expect(second.id).toBe(first.id);
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM remote_operations").get()).toMatchObject({ count: 1 });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects an idempotency key reused with different content", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.repository.createRemoteOperation({
        id: "operation-1",
        operationType: "create_pr",
        idempotencyKey: "run-1:create-pr",
        requestHash: "a".repeat(64),
      });
      expect(() => harness.repository.createRemoteOperation({
        id: "operation-2",
        operationType: "create_pr",
        idempotencyKey: "run-1:create-pr",
        requestHash: "b".repeat(64),
      })).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
    } finally {
      await harness.cleanup();
    }
  });

  it("does not retry an operation with an unknown outcome", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.repository.createRemoteOperation({
        id: "operation-1",
        operationType: "create_pr",
        idempotencyKey: "run-1:create-pr",
        requestHash: "a".repeat(64),
      });
      harness.repository.startRemoteOperation("run-1:create-pr");
      harness.repository.setRemoteOperationState({ idempotencyKey: "run-1:create-pr", state: "unknown", error: "response lost" });
      expect(() => harness.repository.startRemoteOperation("run-1:create-pr"))
        .toThrowError(expect.objectContaining({ code: "remote_operation_unknown" }));
    } finally {
      await harness.cleanup();
    }
  });
});
