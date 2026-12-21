import { describe, expect, it } from "vitest";
import { SchemaValidator } from "../src/contracts/schema-validator.js";
import { validAttemptResult, validEvidence, validTaskEnvelope, testHeadSha, testContentHash } from "./helpers/contracts.js";

describe("operational contracts", () => {
  it("validates a task envelope and rejects unknown fields", async () => {
    const validator = await SchemaValidator.create();
    expect(validator.validate("task-envelope.schema.json", validTaskEnvelope)).toEqual(validTaskEnvelope);
    expect(() => validator.validate("task-envelope.schema.json", { ...validTaskEnvelope, unexpected: true }))
      .toThrowError(expect.objectContaining({ code: "contract_validation_failed" }));
  });

  it.each(["completed", "partial", "changes_requested", "needs_input", "blocked", "failed"])
    ("accepts the attempt status %s", async (status) => {
      const validator = await SchemaValidator.create();
      const result = { ...validAttemptResult, status };
      expect(validator.validate("attempt-result.schema.json", result)).toEqual(result);
    });

  it("validates local approval and operation context", async () => {
    const validator = await SchemaValidator.create();
    const approval = {
      id: "approval-1",
      run_id: "run-1",
      kind: "local",
      head_sha: testHeadSha,
      actor: { id: "user-1", type: "user" },
      decision: "approved",
      created_at: "2026-01-01T00:00:00Z",
    };
    const operation = {
      run_id: "run-1",
      idempotency_key: "run-1:create-pr",
      request_hash: testContentHash,
      expected_head_sha: testHeadSha,
    };
    expect(validator.validate("approval.schema.json", approval)).toEqual(approval);
    expect(validator.validate("operation-context.schema.json", operation)).toEqual(operation);
  });

  it("requires evidence to be tied to a commit and a content hash", async () => {
    const validator = await SchemaValidator.create();
    expect(() => validator.validate("evidence-ref.schema.json", { ...validEvidence, head_sha: "not-a-sha" }))
      .toThrowError(expect.objectContaining({ code: "contract_validation_failed" }));
  });
});
