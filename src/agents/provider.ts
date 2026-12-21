import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";

export interface AdapterManifest {
  id: string;
  version: string;
  capabilities: Record<string, boolean | string | number>;
}

export interface HealthResult {
  status: "healthy" | "degraded" | "unavailable";
  checks: Array<{
    id: string;
    status: "passed" | "failed" | "skipped";
    detail?: string;
  }>;
}

export interface ModelDescriptor {
  provider: string;
  model: string;
  capabilities: {
    reasoning: "low" | "medium" | "high";
    structuredOutput: boolean;
    toolUse: boolean;
    shell: boolean;
    repositoryEditing: boolean;
    browser: boolean;
    streaming: boolean;
    webSearch: boolean;
    webFetch: boolean;
  };
  contextWindow?: number;
  costProfile?: string;
}

export type AgentEvent =
  | { type: "log"; message: string }
  | { type: "tool_started"; tool: string; inputHash: string }
  | { type: "tool_finished"; tool: string; outcome: string }
  | { type: "usage"; inputTokens?: number; outputTokens?: number; cost?: number }
  | { type: "warning"; code: string; message: string };

export interface AgentExecutionOptions {
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

export interface AgentProvider {
  manifest(): AdapterManifest;
  discoverModels(): Promise<ModelDescriptor[]>;
  healthCheck(): Promise<HealthResult>;
  execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult>;
  cancel(attemptId: string): Promise<void>;
}
