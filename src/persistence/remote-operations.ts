import { FactoryError } from "../errors/factory-error.js";
import type { FactoryDatabase } from "./database.js";

export interface RemoteOperationRecord {
  id: string;
  runId: string | null;
  operationType: string;
  idempotencyKey: string;
  requestHash: string;
  state: "planned" | "in_flight" | "confirmed" | "unknown" | "failed";
  remoteReference: string | null;
  lastError: string | null;
}

/** Shared idempotent-operation ledger used by run-scoped and project-scoped repositories. */
export class RemoteOperationRepository {
  constructor(readonly database: FactoryDatabase) {}

  createRemoteOperation(input: {
    id: string;
    runId?: string;
    operationType: string;
    idempotencyKey: string;
    requestHash: string;
  }): RemoteOperationRecord {
    const existing = this.getRemoteOperationByKey(input.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== input.requestHash) {
        throw new FactoryError({ code: "idempotency_conflict", message: "Idempotency key was reused with different content" });
      }
      return existing;
    }
    this.database.prepare(`INSERT INTO remote_operations (
      id, run_id, operation_type, idempotency_key, request_hash, state, created_at
    ) VALUES (?, ?, ?, ?, ?, 'planned', ?)`).run(
      input.id, input.runId ?? null, input.operationType, input.idempotencyKey, input.requestHash, new Date().toISOString(),
    );
    return this.getRemoteOperationByKey(input.idempotencyKey)!;
  }

  getRemoteOperationByKey(key: string): RemoteOperationRecord | null {
    const row = this.database.prepare("SELECT * FROM remote_operations WHERE idempotency_key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? this.mapRecord(row) : null;
  }

  /** All remote operations, optionally of one run, oldest first. */
  listRemoteOperations(filter: { runId?: string } = {}): RemoteOperationRecord[] {
    const rows = filter.runId
      ? this.database.prepare("SELECT * FROM remote_operations WHERE run_id = ? ORDER BY created_at, id").all(filter.runId)
      : this.database.prepare("SELECT * FROM remote_operations ORDER BY created_at, id").all();
    return (rows as Array<Record<string, unknown>>).map((row) => this.mapRecord(row));
  }

  /** Explicit operator retry: only a known-failed operation may be discarded and planned again. */
  deleteFailedRemoteOperation(idempotencyKey: string): void {
    const operation = this.getRemoteOperationByKey(idempotencyKey);
    if (!operation) throw new FactoryError({ code: "remote_operation_not_found", message: `Remote operation not found: ${idempotencyKey}` });
    if (operation.state !== "failed") {
      throw new FactoryError({
        code: "remote_operation_retry_invalid",
        message: `Only a failed remote operation can be retried explicitly; ${idempotencyKey} is ${operation.state}`,
        details: { state: operation.state },
      });
    }
    this.database.prepare("DELETE FROM remote_operations WHERE idempotency_key = ? AND state = 'failed'").run(idempotencyKey);
  }

  private mapRecord(row: Record<string, unknown>): RemoteOperationRecord {
    return {
      id: String(row.id),
      runId: row.run_id ? String(row.run_id) : null,
      operationType: String(row.operation_type),
      idempotencyKey: String(row.idempotency_key),
      requestHash: String(row.request_hash),
      state: row.state as RemoteOperationRecord["state"],
      remoteReference: row.remote_reference ? String(row.remote_reference) : null,
      lastError: row.last_error ? String(row.last_error) : null,
    };
  }

  startRemoteOperation(idempotencyKey: string): void {
    const operation = this.getRemoteOperationByKey(idempotencyKey);
    if (!operation) throw new FactoryError({ code: "remote_operation_not_found", message: "Remote operation not found" });
    if (operation.state === "unknown") {
      throw new FactoryError({ code: "remote_operation_unknown", message: "Unknown remote operations must be reconciled before retrying" });
    }
    if (operation.state !== "planned") {
      throw new FactoryError({ code: "remote_operation_conflict", message: `Cannot start operation in state ${operation.state}` });
    }
    this.database.prepare("UPDATE remote_operations SET state = 'in_flight' WHERE idempotency_key = ?")
      .run(idempotencyKey);
  }

  setRemoteOperationState(input: {
    idempotencyKey: string;
    state: "confirmed" | "unknown" | "failed";
    remoteReference?: string;
    error?: string;
  }): void {
    this.database.prepare(`UPDATE remote_operations SET state = ?, remote_reference = ?, last_error = ?, confirmed_at = ?
      WHERE idempotency_key = ?`).run(
      input.state,
      input.remoteReference ?? null,
      input.error ?? null,
      input.state === "confirmed" ? new Date().toISOString() : null,
      input.idempotencyKey,
    );
  }
}
