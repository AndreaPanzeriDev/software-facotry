import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";

/** Prompt used when the Core did not compose a role-specific prompt. */
export function attemptPrompt(task: TaskEnvelope): string {
  return [
    "Execute exactly one factory attempt. Do not create commits, pull requests, issues or merges.",
    "Do not modify files outside the assigned workspace. Return only one JSON object, without markdown.",
    "Required fields: schema_version=1, attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work.",
    "status must be completed. Set artifacts=[], checks=[], findings=[], uncertainties=[], remaining_work=[] exactly; do not add check or finding objects. Use a short nonempty summary.",
    `attempt_id: ${task.attempt_id}`,
    `head_sha: ${task.base_sha}`,
    `role: ${task.role}`,
    `work_item: ${JSON.stringify(task.work_item)}`,
  ].join("\n");
}

/** Extracts the attempt JSON object from a model answer that may be wrapped in prose or a code fence. */
export function parseAttemptResult(text: string, provider: string): AttemptResult {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new FactoryError({ code: "provider_output_invalid", message: `${provider} output does not contain a JSON object` });
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as AttemptResult;
  } catch (error) {
    throw new FactoryError({ code: "provider_output_invalid", message: `${provider} output is not valid JSON`, cause: error });
  }
}
