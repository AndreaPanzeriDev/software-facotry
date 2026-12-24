import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      const result = status === "needs_input"
        ? { ...validAttemptResult, status, questions: [{ question: "Which format?", recommended_answer: "CSV" }] }
        : { ...validAttemptResult, status };
      expect(validator.validate("attempt-result.schema.json", result)).toEqual(result);
    });

  it("requires non-empty structured questions for needs_input", async () => {
    const validator = await SchemaValidator.create();
    expect(() => validator.validate("attempt-result.schema.json", { ...validAttemptResult, status: "needs_input" }))
      .toThrowError(expect.objectContaining({ code: "contract_validation_failed" }));
    expect(() => validator.validate("attempt-result.schema.json", {
      ...validAttemptResult, status: "needs_input", questions: [],
    })).toThrowError(expect.objectContaining({ code: "contract_validation_failed" }));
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

  it("loads the bundled schemas when the command runs from another project", async () => {
    const previous = process.cwd();
    const temporary = await mkdtemp(join(tmpdir(), "factory-schemas-"));
    process.chdir(temporary);
    try {
      const validator = await SchemaValidator.create();
      expect(validator.validate("attempt-result.schema.json", validAttemptResult)).toEqual(validAttemptResult);
    } finally {
      process.chdir(previous);
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it("reports a missing schema directory instead of an unreadable directory", async () => {
    await expect(SchemaValidator.create(join(tmpdir(), "factory-schemas-that-do-not-exist")))
      .rejects.toMatchObject({ code: "schemas_not_found" });
  });
});
