import type { GitHubWriter } from "../adapters/github/types.js";
import type { RemoteOperationRepository } from "../persistence/remote-operations.js";
import type { RunRecord } from "../persistence/runs.js";
import { runRemoteOperation } from "../remote/operations.js";
import {
  PROJECT_STATUS,
  projectStatusForRun,
  projectStatusSlug,
  type ProjectStatus,
} from "./project-status.js";

export interface ApplyProjectStatusInput {
  repository: RemoteOperationRepository;
  github: GitHubWriter;
  issueNumber: number;
  status: ProjectStatus;
  key: string;
  runId?: string;
}

/** Applies one idempotent board status mutation through the remote-operation ledger. */
export async function applyProjectStatus(input: ApplyProjectStatusInput): Promise<string> {
  return runRemoteOperation(input.repository, {
    key: input.key,
    type: "set_project_status",
    ...(input.runId ? { runId: input.runId } : {}),
    payload: { issueNumber: input.issueNumber, status: input.status },
    execute: (operation) => input.github.setProjectStatus({ issueNumber: input.issueNumber, status: input.status }, operation),
    reference: () => String(input.issueNumber),
  });
}

export interface SyncRunStatusResult {
  status: ProjectStatus | null;
  warning?: string;
}

/**
 * Mirrors the run lifecycle on the GitHub Project: In Progress while working,
 * Pull Request once the production PR is open, Done after the merge is verified.
 * A board update failure is reported as a warning and never invalidates the run.
 */
export async function syncRunProjectStatus(input: {
  repository: RemoteOperationRepository;
  github: GitHubWriter;
  run: RunRecord;
  issueNumber: number | null;
}): Promise<SyncRunStatusResult> {
  const status = projectStatusForRun(input.run);
  if (!status || input.issueNumber === null) return { status };
  try {
    await applyProjectStatus({
      repository: input.repository,
      github: input.github,
      issueNumber: input.issueNumber,
      status,
      key: `${input.run.id}:project-status:${projectStatusSlug(status)}`,
      runId: input.run.id,
    });
    return { status };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "unknown_error";
    const message = error instanceof Error ? error.message : String(error);
    return { status, warning: `project status ${status} not updated (${code}): ${message}` };
  }
}

export function readyStatusKey(workItemId: string, readyAuthorizedAt: string): string {
  return `work-item:${workItemId}:project-status:${projectStatusSlug(PROJECT_STATUS.ready)}:${readyAuthorizedAt}`;
}
