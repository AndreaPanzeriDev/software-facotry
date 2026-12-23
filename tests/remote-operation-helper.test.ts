import { describe, expect, it } from "vitest";
import { runRemoteOperation } from "../src/remote/operations.js";
import { createDatabaseHarness } from "./helpers/database.js";

describe("runRemoteOperation", () => {
  it("replays a confirmed operation without calling the remote again", async () => {
    const harness = await createDatabaseHarness();
    try {
      let calls = 0;
      const input = {
        key: "run-1:create-pr",
        type: "create_pr",
        runId: "run-1",
        payload: { title: "Feature" },
        execute: async () => {
          calls += 1;
          return { number: 7 };
        },
        reference: (result: { number: number }) => String(result.number),
      };
      expect(await runRemoteOperation(harness.repository, input)).toBe("7");
      expect(await runRemoteOperation(harness.repository, input)).toBe("7");
      expect(calls).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects the same key with different content", async () => {
    const harness = await createDatabaseHarness();
    try {
      await runRemoteOperation(harness.repository, {
        key: "run-1:create-pr",
        type: "create_pr",
        runId: "run-1",
        payload: { title: "Feature" },
        execute: async () => ({ number: 7 }),
        reference: (result: { number: number }) => String(result.number),
      });
      await expect(runRemoteOperation(harness.repository, {
        key: "run-1:create-pr",
        type: "create_pr",
        runId: "run-1",
        payload: { title: "Different" },
        execute: async () => ({ number: 8 }),
        reference: (result: { number: number }) => String(result.number),
      })).rejects.toMatchObject({ code: "idempotency_conflict" });
    } finally {
      await harness.cleanup();
    }
  });

  it("never retries an operation whose outcome is unknown", async () => {
    const harness = await createDatabaseHarness();
    try {
      let calls = 0;
      const input = {
        key: "run-1:create-pr",
        type: "create_pr",
        runId: "run-1",
        payload: { title: "Feature" },
        execute: async () => {
          calls += 1;
          throw Object.assign(new Error("response lost"), { name: "FactoryError" });
        },
        reference: () => "unused",
      };
      await expect(runRemoteOperation(harness.repository, input)).rejects.toBeDefined();
      expect(harness.repository.getRemoteOperationByKey("run-1:create-pr")?.state).toBe("failed");
      await expect(runRemoteOperation(harness.repository, input)).rejects.toMatchObject({ code: "remote_operation_conflict" });
      expect(calls).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });
});
