import { FactoryError } from "../errors/factory-error.js";
import { hashConfiguration } from "../config/hash.js";
import type { OperationContext } from "../contracts/generated/operation-context.js";
import type { RemoteOperationRepository } from "../persistence/remote-operations.js";

export interface RemoteOperationInput<T> {
  /** Fully qualified idempotency key. */
  key: string;
  type: string;
  runId?: string;
  payload: unknown;
  expectedHeadSha?: string;
  execute: (operation: OperationContext) => Promise<T>;
  reference: (result: T) => string;
}

export function buildOperationContext(input: { runId: string; key: string; payload: unknown; expectedHeadSha?: string }): OperationContext {
  return {
    run_id: input.runId,
    idempotency_key: input.key,
    request_hash: hashConfiguration(input.payload),
    ...(input.expectedHeadSha ? { expected_head_sha: input.expectedHeadSha } : {}),
  };
}

/**
 * Runs one remote mutation at most once per idempotency key.
 * Confirmed operations replay their recorded reference, unknown outcomes require
 * explicit reconciliation, and failed operations are never silently retried.
 */
export async function runRemoteOperation<T>(repository: RemoteOperationRepository, input: RemoteOperationInput<T>): Promise<string> {
  const operation = buildOperationContext({
    runId: input.runId ?? "project",
    key: input.key,
    payload: input.payload,
    ...(input.expectedHeadSha ? { expectedHeadSha: input.expectedHeadSha } : {}),
  });
  const existing = repository.getRemoteOperationByKey(input.key);
  if (existing) {
    if (existing.requestHash !== operation.request_hash) {
      throw new FactoryError({
        code: "idempotency_conflict",
        message: `Remote operation ${input.key} was recorded with different content`,
      });
    }
    if (existing.state === "confirmed" && existing.remoteReference) return existing.remoteReference;
    throw new FactoryError({
      code: existing.state === "unknown" ? "remote_operation_unknown" : "remote_operation_conflict",
      message: `Remote operation ${input.key} is ${existing.state}`,
    });
  }
  repository.createRemoteOperation({
    id: `remote-${input.key}`,
    ...(input.runId ? { runId: input.runId } : {}),
    operationType: input.type,
    idempotencyKey: operation.idempotency_key,
    requestHash: operation.request_hash,
  });
  repository.startRemoteOperation(operation.idempotency_key);
  try {
    const result = await input.execute(operation);
    const reference = input.reference(result);
    repository.setRemoteOperationState({ idempotencyKey: operation.idempotency_key, state: "confirmed", remoteReference: reference });
    return reference;
  } catch (error) {
    repository.setRemoteOperationState({
      idempotencyKey: operation.idempotency_key,
      state: error instanceof FactoryError && error.outcome === "unknown" ? "unknown" : "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
