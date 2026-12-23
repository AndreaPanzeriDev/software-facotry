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

  it("lists operations by run and allows an explicit retry only for a failed one", async () => {
    const harness = await createDatabaseHarness();
    try {
      const repository = harness.repository;
      repository.createRemoteOperation({ id: "op-1", runId: "run-1", operationType: "create_pr", idempotencyKey: "run-1:create-pr", requestHash: "a".repeat(64) });
      repository.startRemoteOperation("run-1:create-pr");
      repository.setRemoteOperationState({ idempotencyKey: "run-1:create-pr", state: "failed", error: "HTTP 405" });
      repository.createRemoteOperation({ id: "op-2", operationType: "push", idempotencyKey: "project:push", requestHash: "b".repeat(64) });
      repository.startRemoteOperation("project:push");
      repository.setRemoteOperationState({ idempotencyKey: "project:push", state: "confirmed", remoteReference: "abc" });

      expect(repository.listRemoteOperations({ runId: "run-1" })).toEqual([
        expect.objectContaining({ idempotencyKey: "run-1:create-pr", state: "failed", lastError: "HTTP 405" }),
      ]);
      expect(repository.listRemoteOperations()).toHaveLength(2);

      expect(() => repository.deleteFailedRemoteOperation("project:push"))
        .toThrowError(expect.objectContaining({ code: "remote_operation_retry_invalid" }));
      expect(() => repository.deleteFailedRemoteOperation("missing"))
        .toThrowError(expect.objectContaining({ code: "remote_operation_not_found" }));
      repository.deleteFailedRemoteOperation("run-1:create-pr");
      expect(repository.getRemoteOperationByKey("run-1:create-pr")).toBeNull();
      // A fresh retry starts from planned again.
      repository.createRemoteOperation({ id: "op-1b", runId: "run-1", operationType: "create_pr", idempotencyKey: "run-1:create-pr", requestHash: "a".repeat(64) });
      expect(repository.getRemoteOperationByKey("run-1:create-pr")?.state).toBe("planned");
    } finally {
      await harness.cleanup();
    }
  });
});
