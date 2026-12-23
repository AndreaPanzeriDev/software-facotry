import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AdapterManifest, AgentExecutionOptions, AgentProvider, HealthResult, ModelDescriptor } from "./provider.js";
import { attemptPrompt, parseAttemptResult } from "./prompt.js";

const execFileAsync = promisify(execFile);

export type CliExecutor = (
  args: string[],
  options: { cwd: string; signal?: AbortSignal; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export function cliExecutor(binary: string): CliExecutor {
  return async (args, options) => {
    const result = await execFileAsync(binary, args, {
      cwd: options.cwd,
      maxBuffer: 20 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
    });
    return { stdout: result.stdout, stderr: result.stderr };
  };
}

interface ClaudeResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export interface ClaudeCodeOptions {
  model: string;
  executor?: CliExecutor;
  binary?: string;
  /** Skip project hooks, skills and MCP servers. Needs ANTHROPIC_API_KEY instead of a subscription login. */
  bare?: boolean;
  /** MCP configuration used when a task needs a browser. Its presence is what makes the browser capability true. */
  mcpConfig?: string;
  mcpTools?: string[];
  extraArgs?: string[];
}

/** Runs `claude -p` in the task workspace and reads the structured result of the CLI. */
export class ClaudeCodeProvider implements AgentProvider {
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly options: ClaudeCodeOptions) {}

  manifest(): AdapterManifest {
    return { id: "claude_code", version: "1.0.0", capabilities: { github_write: false, tools: "cli", tool_enforcement: "allowlist" } };
  }

  async discoverModels(): Promise<ModelDescriptor[]> {
    return [{
      provider: "claude_code",
      model: this.options.model,
      capabilities: {
        reasoning: "high",
        structuredOutput: true,
        toolUse: true,
        shell: true,
        repositoryEditing: true,
        browser: Boolean(this.options.mcpConfig),
        streaming: true,
        webSearch: false,
        webFetch: true,
      },
    }];
  }

  async healthCheck(): Promise<HealthResult> {
    try {
      await this.executor()(["--version"], { cwd: process.cwd(), timeout: 10_000 });
      return { status: "healthy", checks: [{ id: "claude_cli", status: "passed" }] };
    } catch (error) {
      return {
        status: "unavailable",
        checks: [{ id: "claude_cli", status: "failed", detail: error instanceof Error ? error.message : String(error) }],
      };
    }
  }

  async execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult> {
    const controller = new AbortController();
    this.controllers.set(task.attempt_id, controller);
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const allowed = allowedTools(task, this.options);
      const args = [
        "-p", task.prompt ?? attemptPrompt(task),
        "--output-format", "json",
        "--model", this.options.model,
        "--permission-mode", "acceptEdits",
        ...(allowed.length > 0 ? ["--allowedTools", allowed.join(",")] : []),
        ...(this.options.mcpConfig ? ["--mcp-config", this.options.mcpConfig] : []),
        ...(this.options.bare ? ["--bare"] : []),
        ...(this.options.extraArgs ?? []),
      ];
      const { stdout, stderr } = await this.executor()(args, {
        cwd: task.workspace_path,
        signal,
        ...(task.budget.max_seconds ? { timeout: task.budget.max_seconds * 1000 } : {}),
      });
      const payload = parseClaudeOutput(stdout, stderr);
      if (payload.usage) {
        options.onEvent({
          type: "usage",
          ...(payload.usage.input_tokens === undefined ? {} : { inputTokens: payload.usage.input_tokens }),
          ...(payload.usage.output_tokens === undefined ? {} : { outputTokens: payload.usage.output_tokens }),
          ...(payload.total_cost_usd === undefined ? {} : { cost: payload.total_cost_usd }),
        });
      }
      if (payload.structured_output !== undefined && payload.structured_output !== null) {
        return payload.structured_output as AttemptResult;
      }
      return parseAttemptResult(payload.result ?? "", "Claude Code");
    } finally {
      this.controllers.delete(task.attempt_id);
    }
  }

  async cancel(attemptId: string): Promise<void> {
    this.controllers.get(attemptId)?.abort();
  }

  private executor(): CliExecutor {
    return this.options.executor ?? cliExecutor(this.options.binary ?? "claude");
  }
}

function allowedTools(task: TaskEnvelope, options: ClaudeCodeOptions): string[] {
  const tools: string[] = [];
  if (task.allowed_tools.includes("read")) tools.push("Read", "Glob", "Grep");
  if (task.allowed_tools.includes("write")) tools.push("Write", "Edit");
  if (task.allowed_tools.includes("shell")) tools.push("Bash");
  if (task.allowed_tools.includes("browser") && options.mcpConfig) tools.push(...(options.mcpTools ?? ["mcp__browser__*"]));
  return tools;
}

function parseClaudeOutput(stdout: string, stderr: string): ClaudeResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new FactoryError({ code: "provider_output_empty", message: `Claude Code returned no output: ${stderr}` });
  }
  let payload: ClaudeResult | ClaudeResult[];
  try {
    payload = JSON.parse(trimmed) as ClaudeResult | ClaudeResult[];
  } catch (error) {
    throw new FactoryError({ code: "provider_output_invalid", message: "Claude Code output is not valid JSON", cause: error });
  }
  const result = Array.isArray(payload)
    ? [...payload].reverse().find((entry) => entry.type === "result" || entry.result !== undefined)
    : payload;
  if (!result) {
    throw new FactoryError({ code: "provider_output_empty", message: "Claude Code output has no result" });
  }
  if (result.is_error === true) {
    throw new FactoryError({ code: "provider_execution_failed", message: `Claude Code reported an error: ${result.result ?? result.subtype ?? "unknown"}` });
  }
  return result;
}
