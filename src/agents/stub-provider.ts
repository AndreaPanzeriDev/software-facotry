import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AdapterManifest, AgentEvent, AgentExecutionOptions, AgentProvider, HealthResult, ModelDescriptor } from "./provider.js";

export interface StubScenario {
  status?: AttemptResult["status"];
  headSha?: string;
  attemptId?: string;
  summary?: string;
  delayMs?: number;
  malformed?: boolean;
  errorCode?: string;
  logMessage?: string;
  result?: Record<string, unknown>;
}

const allCapabilities: ModelDescriptor["capabilities"] = {
  reasoning: "high",
  structuredOutput: true,
  toolUse: true,
  shell: true,
  repositoryEditing: true,
  browser: true,
  streaming: true,
  webSearch: true,
  webFetch: true,
};

export class StubProvider implements AgentProvider {
  readonly cancelledAttempts = new Set<string>();
  private readonly scenarios: Map<string, StubScenario>;
  private readonly models: ModelDescriptor[];

  constructor(options: { scenarios?: Record<string, StubScenario>; capabilities?: Partial<ModelDescriptor["capabilities"]> } = {}) {
    this.scenarios = new Map(Object.entries(options.scenarios ?? {}));
    this.models = [{
      provider: "stub",
      model: "stub-model",
      capabilities: { ...allCapabilities, ...options.capabilities },
    }];
  }

  manifest(): AdapterManifest {
    return { id: "stub", version: "1.0.0", capabilities: { github_write: false } };
  }

  async discoverModels(): Promise<ModelDescriptor[]> {
    return this.models;
  }

  async healthCheck(): Promise<HealthResult> {
    return { status: "healthy", checks: [{ id: "stub", status: "passed" }] };
  }

  async execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult> {
    const scenario = this.scenarios.get(task.role) ?? {};
    options.onEvent({ type: "log", message: scenario.logMessage ?? `Executing ${task.role}` });
    if (scenario.delayMs) await wait(scenario.delayMs, options.signal);
    if (scenario.errorCode) {
      throw new FactoryError({ code: scenario.errorCode, message: `Stub failure: ${scenario.errorCode}` });
    }
    if (scenario.malformed) return { invalid: true } as unknown as AttemptResult;
    return {
      schema_version: 1,
      attempt_id: scenario.attemptId ?? task.attempt_id,
      status: scenario.status ?? "completed",
      head_sha: scenario.headSha ?? task.base_sha,
      summary: scenario.summary ?? `Stub ${task.role} completed`,
      artifacts: [],
      checks: [],
      findings: [],
      uncertainties: [],
      remaining_work: scenario.status === "partial" ? ["Remaining stub work"] : [],
      ...(scenario.result ? { result: scenario.result } : {}),
    };
  }

  async cancel(attemptId: string): Promise<void> {
    this.cancelledAttempts.add(attemptId);
  }
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new FactoryError({ code: "provider_aborted", message: "Stub execution was aborted" }));
    }, { once: true });
  });
}
