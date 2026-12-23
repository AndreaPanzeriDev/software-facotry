import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AdapterManifest, AgentExecutionOptions, AgentProvider, HealthResult, ModelDescriptor } from "./provider.js";
import { attemptPrompt, parseAttemptResult } from "./prompt.js";

const execFileAsync = promisify(execFile);
export type OpenCodeExecutor = (args: string[], options: { cwd: string; signal?: AbortSignal; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;

const defaultExecutor: OpenCodeExecutor = async (args, options) => {
  const result = await execFileAsync("opencode", args, {
    cwd: options.cwd,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout ? { timeout: options.timeout } : {}),
    maxBuffer: 20 * 1024 * 1024,
  });
  return { stdout: result.stdout, stderr: result.stderr };
};

const capabilities: ModelDescriptor["capabilities"] = {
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

export class OpenCodeProvider implements AgentProvider {
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly options: {
      model?: string;
      cwd?: string;
      executor?: OpenCodeExecutor;
      /** OpenCode agent name; a restricted custom agent is how a project narrows the CLI tools. */
      agent?: string;
      /** Honest capability overrides when the local setup lacks browser or web tools. */
      capabilities?: Partial<ModelDescriptor["capabilities"]>;
    } = {},
  ) {}

  manifest(): AdapterManifest {
    return {
      id: "opencode",
      version: "1.0.0",
      // The CLI keeps its own tools; the Core can verify writes and outputs but not reads.
      capabilities: { github_write: false, tool_enforcement: "prompt" },
    };
  }

  async discoverModels(): Promise<ModelDescriptor[]> {
    return [{
      provider: "opencode-go",
      model: this.options.model ?? "kimi-k3.1-pro",
      capabilities: { ...capabilities, ...(this.options.capabilities ?? {}) },
    }];
  }

  async healthCheck(): Promise<HealthResult> {
    try {
      await this.executor()(["--version"], { cwd: this.options.cwd ?? process.cwd(), timeout: 10_000 });
      return { status: "healthy", checks: [{ id: "opencode_cli", status: "passed" }] };
    } catch (error) {
      return { status: "unavailable", checks: [{ id: "opencode_cli", status: "failed", detail: error instanceof Error ? error.message : String(error) }] };
    }
  }

  async execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult> {
    const model = this.options.model ?? "kimi-k3.1-pro";
    const controller = new AbortController();
    this.controllers.set(task.attempt_id, controller);
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const modelArg = model.includes("/") ? model : `opencode-go/${model}`;
      const args = [
        "run", "--format", "json", "--model", modelArg,
        ...(this.options.agent ? ["--agent", this.options.agent] : []),
        "--title", `Factory ${task.run_id}`, "--archived", task.prompt ?? attemptPrompt(task),
      ];
      let stdout = "";
      let stderr = "";
      try {
        const output = await this.executor()(args, {
          cwd: task.workspace_path,
          signal,
          ...(task.budget.max_seconds ? { timeout: task.budget.max_seconds * 1000 } : {}),
        });
        stdout = output.stdout;
        stderr = output.stderr;
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string; message?: string };
        throw openCodeFailure(failure.stdout ?? "", failure.stderr ?? failure.message ?? String(error), error);
      }

      let text = "";
      let failure: OpenCodeFailure | undefined;
      for (const line of stdout.split("\n").filter(Boolean)) {
        let event: any;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === "text" && event.part?.text) text += event.part.text;
        if (event.type === "step_finish" && event.part?.tokens) {
          options.onEvent({
            type: "usage",
            inputTokens: event.part.tokens.input,
            outputTokens: event.part.tokens.output,
            cost: event.part.cost,
          });
        }
        if (event.type === "error") failure = event.error ?? {};
      }
      if (failure) throw openCodeFailure("", `OpenCode reported an error: ${failure.message ?? "unknown"}`, undefined, failure);
      if (!text) throw new FactoryError({ code: "provider_output_empty", message: `OpenCode returned no text: ${stderr}` });
      return parseAttemptResult(text, "OpenCode");
    } finally {
      this.controllers.delete(task.attempt_id);
    }
  }

  async cancel(attemptId: string): Promise<void> {
    this.controllers.get(attemptId)?.abort();
  }

  private executor(): OpenCodeExecutor {
    return this.options.executor ?? defaultExecutor;
  }
}

interface OpenCodeFailure {
  type?: string;
  message?: string;
  status?: number;
  retryAfterMs?: number;
}

/** Turns a CLI failure into a coded factory error, keeping the rate-limit case distinguishable and retryable. */
function openCodeFailure(stdout: string, detail: string, cause?: unknown, reported?: OpenCodeFailure): FactoryError {
  let failure = reported;
  if (!failure) {
    for (const line of stdout.split("\n").filter(Boolean)) {
      try {
        const event = JSON.parse(line) as { type?: string; error?: OpenCodeFailure };
        if (event.type === "error" && event.error) failure = event.error;
      } catch {
        // a line that is not an event is not an error report
      }
    }
  }
  const limited = failure?.status === 429 || /limit/i.test(failure?.type ?? "") || /usage limit/i.test(detail);
  return new FactoryError({
    code: limited ? "provider_rate_limited" : "provider_execution_failed",
    message: `OpenCode failed: ${failure?.message ?? detail.slice(0, 500) ?? "unknown"}`,
    retryable: limited,
    details: {
      ...(failure?.type ? { type: failure.type } : {}),
      ...(failure?.status === undefined ? {} : { status: failure.status }),
      ...(failure?.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
    },
    ...(cause === undefined ? {} : { cause }),
  });
}
