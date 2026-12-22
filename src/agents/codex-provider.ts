import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AdapterManifest, AgentExecutionOptions, AgentProvider, HealthResult, ModelDescriptor } from "./provider.js";
import { attemptPrompt, parseAttemptResult } from "./prompt.js";
import { cliExecutor, type CliExecutor } from "./claude-code-provider.js";

interface CodexEvent {
  type?: string;
  item?: { type?: string; text?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: string;
  error?: { message?: string };
}

export interface CodexProviderOptions {
  model: string;
  executor?: CliExecutor;
  binary?: string;
  /** Overrides the sandbox chosen from the tools the task allows. */
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  extraArgs?: string[];
}

/** Runs `codex exec --json` in the task workspace and reads the last agent message. */
export class CodexProvider implements AgentProvider {
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly options: CodexProviderOptions) {}

  manifest(): AdapterManifest {
    return { id: "codex", version: "1.0.0", capabilities: { github_write: false, tools: "cli", tool_enforcement: "sandbox" } };
  }

  async discoverModels(): Promise<ModelDescriptor[]> {
    return [{
      provider: "codex",
      model: this.options.model,
      capabilities: {
        reasoning: "high",
        structuredOutput: true,
        toolUse: true,
        shell: true,
        repositoryEditing: true,
        browser: false,
        streaming: true,
        webSearch: true,
        webFetch: false,
      },
    }];
  }

  async healthCheck(): Promise<HealthResult> {
    try {
      await this.executor()(["--version"], { cwd: process.cwd(), timeout: 10_000 });
      return { status: "healthy", checks: [{ id: "codex_cli", status: "passed" }] };
    } catch (error) {
      return {
        status: "unavailable",
        checks: [{ id: "codex_cli", status: "failed", detail: error instanceof Error ? error.message : String(error) }],
      };
    }
  }

  async execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult> {
    const controller = new AbortController();
    this.controllers.set(task.attempt_id, controller);
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const writable = task.allowed_tools.includes("write") || task.allowed_tools.includes("shell");
      const args = [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--sandbox", this.options.sandbox ?? (writable ? "workspace-write" : "read-only"),
        "--model", this.options.model,
        ...(this.options.extraArgs ?? []),
        task.prompt ?? attemptPrompt(task),
      ];
      const { stdout, stderr } = await this.executor()(args, {
        cwd: task.workspace_path,
        signal,
        ...(task.budget.max_seconds ? { timeout: task.budget.max_seconds * 1000 } : {}),
      });
      return parseCodexOutput(stdout, stderr, options);
    } finally {
      this.controllers.delete(task.attempt_id);
    }
  }

  async cancel(attemptId: string): Promise<void> {
    this.controllers.get(attemptId)?.abort();
  }

  private executor(): CliExecutor {
    return this.options.executor ?? cliExecutor(this.options.binary ?? "codex");
  }
}

function parseCodexOutput(stdout: string, stderr: string, options: AgentExecutionOptions): AttemptResult {
  let lastMessage = "";
  let sawEvent = false;
  for (const line of stdout.split("\n").filter((entry) => entry.trim() !== "")) {
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      continue;
    }
    sawEvent = true;
    if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) {
      lastMessage = event.item.text;
    }
    if (event.type === "turn.completed" && event.usage) {
      options.onEvent({
        type: "usage",
        ...(event.usage.input_tokens === undefined ? {} : { inputTokens: event.usage.input_tokens }),
        ...(event.usage.output_tokens === undefined ? {} : { outputTokens: event.usage.output_tokens }),
      });
    }
    if (event.type === "turn.failed" || event.type === "error") {
      throw new FactoryError({
        code: "provider_execution_failed",
        message: `Codex reported a failure: ${event.error?.message ?? event.message ?? "unknown"}`,
      });
    }
  }
  if (!lastMessage) {
    throw new FactoryError({
      code: "provider_output_empty",
      message: sawEvent ? "Codex produced no agent message" : `Codex returned no events: ${stderr}`,
    });
  }
  return parseAttemptResult(lastMessage, "Codex");
}
