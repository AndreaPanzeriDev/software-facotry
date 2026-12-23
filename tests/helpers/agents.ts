import type { TaskEnvelope } from "../../src/contracts/generated/task-envelope.js";
import { validTaskEnvelope } from "./contracts.js";
import { baseSha, headSha } from "./database.js";

export function taskFor(role: TaskEnvelope["role"], overrides: Partial<TaskEnvelope> = {}): TaskEnvelope {
  return {
    ...validTaskEnvelope,
    run_id: "run-1",
    attempt_id: `attempt-${role}-1`,
    role,
    base_sha: baseSha,
    allowed_tools: role === "docs_user" ? ["browser"] : ["read", "write", "shell"],
    budget: { max_seconds: 30 },
    ...overrides,
  } as TaskEnvelope;
}

export const resultHeadSha = headSha;
