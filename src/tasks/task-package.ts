import { FactoryError } from "../errors/factory-error.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { WorkItemRecord } from "../persistence/work.js";
import type { RunRecord } from "../persistence/runs.js";

export interface TaskPackageInput {
  run: RunRecord;
  workItem: WorkItemRecord;
  taskId: string;
  attemptId: string;
  role?: TaskEnvelope["role"];
  workspacePath: string;
  allowedTools: TaskEnvelope["allowed_tools"];
  contextPolicy: TaskEnvelope["context_policy"];
  project: TaskEnvelope["project"];
  inputs?: Record<string, unknown>;
  constraints?: TaskEnvelope["constraints"];
  budget?: TaskEnvelope["budget"];
}

/** Builds the normalized task handed to a provider. It needs a published issue and acceptance criteria. */
export function buildTaskPackage(input: TaskPackageInput): TaskEnvelope {
  if (input.workItem.githubIssueNumber === null) {
    throw new FactoryError({ code: "task_package_missing_issue", message: "A task package requires a published GitHub issue" });
  }
  if (input.workItem.acceptanceCriteria.length === 0) {
    throw new FactoryError({ code: "task_package_missing_criteria", message: "A task package requires acceptance criteria" });
  }
  return {
    schema_version: 1,
    task_id: input.taskId,
    run_id: input.run.id,
    attempt_id: input.attemptId,
    role: input.role ?? "build",
    project: input.project,
    work_item: {
      id: input.workItem.id,
      github_issue_number: input.workItem.githubIssueNumber,
      title: input.workItem.title,
      body: input.workItem.body,
      acceptance_criteria: input.workItem.acceptanceCriteria,
    },
    base_sha: input.run.baseSha,
    workspace_path: input.workspacePath,
    allowed_tools: input.allowedTools,
    context_policy: input.contextPolicy,
    constraints: input.constraints ?? {},
    inputs: input.inputs ?? {},
    budget: input.budget ?? {},
  };
}
