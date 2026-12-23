import { createHash } from "node:crypto";
import type { AgentExecutionOptions, AgentProvider } from "../../src/agents/index.js";
import type { AttemptResult } from "../../src/contracts/generated/attempt-result.js";
import type { EvidenceRef } from "../../src/contracts/generated/evidence-ref.js";
import type { TaskEnvelope } from "../../src/contracts/generated/task-envelope.js";

export type RoleBehaviour = (task: TaskEnvelope) => Promise<AttemptResult> | AttemptResult;

/** Deterministic provider whose answer per role is supplied by the test. */
export class RoleProvider implements AgentProvider {
  readonly prompts: string[] = [];

  constructor(private readonly behaviours: Partial<Record<TaskEnvelope["role"], RoleBehaviour>>) {}

  manifest() {
    return { id: "role-provider", version: "1.0.0", capabilities: { github_write: false } };
  }

  async discoverModels() {
    return [{
      provider: "role-provider",
      model: "stub-model",
      capabilities: {
        reasoning: "high" as const,
        structuredOutput: true,
        toolUse: true,
        shell: true,
        repositoryEditing: true,
        browser: true,
        streaming: true,
        webSearch: true,
        webFetch: true,
      },
    }];
  }

  async healthCheck() {
    return { status: "healthy" as const, checks: [{ id: "role-provider", status: "passed" as const }] };
  }

  async execute(task: TaskEnvelope, _options: AgentExecutionOptions): Promise<AttemptResult> {
    this.prompts.push(task.prompt ?? "");
    const behaviour = this.behaviours[task.role];
    if (!behaviour) throw new Error(`No behaviour configured for role ${task.role}`);
    return behaviour(task);
  }

  async cancel(): Promise<void> {}
}

export function attempt(task: TaskEnvelope, overrides: Partial<AttemptResult> = {}): AttemptResult {
  return {
    schema_version: 1,
    attempt_id: task.attempt_id,
    status: "completed",
    head_sha: String(task.inputs.head_sha ?? task.base_sha),
    summary: `Stub ${task.role} completed`,
    artifacts: [],
    checks: [],
    findings: [],
    uncertainties: [],
    remaining_work: [],
    ...overrides,
  } as AttemptResult;
}

export function artifact(input: { id: string; type: EvidenceRef["type"]; uri: string; content: string; headSha: string; privacy?: EvidenceRef["privacy"]; mediaType?: string }): EvidenceRef {
  return {
    id: input.id,
    type: input.type,
    uri: input.uri,
    sha256: createHash("sha256").update(input.content).digest("hex"),
    head_sha: input.headSha,
    media_type: input.mediaType ?? "text/plain",
    privacy: input.privacy ?? "local",
    metadata: {},
  };
}
