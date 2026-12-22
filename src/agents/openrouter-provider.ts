import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AdapterManifest, AgentExecutionOptions, AgentProvider, HealthResult, ModelDescriptor } from "./provider.js";
import { attemptPrompt, parseAttemptResult } from "./prompt.js";
import { executeWorkspaceTool, toolsForContext, type ToolDefinition, type WorkspaceToolContext } from "./workspace-tools.js";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

interface ChatToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments?: string };
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

interface ChatResponse {
  choices?: Array<{ message?: ChatMessage }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
}

export interface OpenRouterProviderOptions {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  maxSteps?: number;
  maxOutputBytes?: number;
  appTitle?: string;
}

/**
 * OpenAI-compatible HTTP provider. The model never touches the machine: the Core
 * executes the workspace tools the task allows and feeds the results back, so the
 * same contract applies as for a local CLI agent.
 */
export class OpenRouterProvider implements AgentProvider {
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly options: OpenRouterProviderOptions) {}

  manifest(): AdapterManifest {
    return { id: "openrouter", version: "1.0.0", capabilities: { github_write: false, tools: "core", tool_enforcement: "core" } };
  }

  async discoverModels(): Promise<ModelDescriptor[]> {
    return [{
      provider: "openrouter",
      model: this.options.model,
      capabilities: {
        reasoning: "high",
        structuredOutput: true,
        toolUse: true,
        shell: true,
        repositoryEditing: true,
        browser: false,
        streaming: false,
        webSearch: false,
        webFetch: false,
      },
    }];
  }

  async healthCheck(): Promise<HealthResult> {
    if (!this.options.apiKey) {
      return { status: "unavailable", checks: [{ id: "openrouter_credential", status: "failed", detail: "No API key configured" }] };
    }
    try {
      const response = await this.fetchImpl()(`${this.baseUrl()}/models`, {
        headers: { authorization: `Bearer ${this.options.apiKey}` },
      });
      if (!response.ok) {
        return { status: "unavailable", checks: [{ id: "openrouter_api", status: "failed", detail: `HTTP ${response.status}` }] };
      }
      return { status: "healthy", checks: [{ id: "openrouter_api", status: "passed" }] };
    } catch (error) {
      return {
        status: "unavailable",
        checks: [{ id: "openrouter_api", status: "failed", detail: error instanceof Error ? error.message : String(error) }],
      };
    }
  }

  async execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult> {
    if (!this.options.apiKey) {
      throw new FactoryError({ code: "provider_credential_missing", message: "OpenRouter needs an API key" });
    }
    const controller = new AbortController();
    this.controllers.set(task.attempt_id, controller);
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const context: WorkspaceToolContext = {
      workspacePath: task.workspace_path,
      allowedPaths: task.context_policy.allowed_paths,
      allowRead: task.allowed_tools.includes("read"),
      allowWrite: task.allowed_tools.includes("write"),
      allowShell: task.allowed_tools.includes("shell"),
      signal,
      ...(this.options.maxOutputBytes ? { maxOutputBytes: this.options.maxOutputBytes } : {}),
    };
    const tools = toolsForContext(context);
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt(tools) },
      { role: "user", content: task.prompt ?? attemptPrompt(task) },
    ];

    try {
      const maxSteps = this.options.maxSteps ?? 25;
      for (let step = 0; step < maxSteps; step += 1) {
        const response = await this.request({
          model: this.options.model,
          messages,
          ...(tools.length > 0 ? { tools: tools.map(toChatTool), tool_choice: "auto" } : {}),
        }, signal);
        if (response.usage) {
          options.onEvent({
            type: "usage",
            ...(response.usage.prompt_tokens === undefined ? {} : { inputTokens: response.usage.prompt_tokens }),
            ...(response.usage.completion_tokens === undefined ? {} : { outputTokens: response.usage.completion_tokens }),
            ...(response.usage.cost === undefined ? {} : { cost: response.usage.cost }),
          });
        }
        const message = response.choices?.[0]?.message;
        if (!message) throw new FactoryError({ code: "provider_output_empty", message: "OpenRouter returned no message" });

        const toolCalls = message.tool_calls ?? [];
        if (toolCalls.length === 0) {
          return parseAttemptResult(message.content ?? "", "OpenRouter");
        }

        messages.push({ role: "assistant", content: message.content ?? null, tool_calls: toolCalls });
        for (const call of toolCalls) {
          const name = call.function?.name ?? "";
          options.onEvent({ type: "tool_started", tool: name, inputHash: hashInput(call.function?.arguments ?? "") });
          let output: string;
          let outcome = "ok";
          try {
            const args = JSON.parse(call.function?.arguments || "{}") as Record<string, unknown>;
            output = await executeWorkspaceTool(name, args, context);
          } catch (error) {
            outcome = error instanceof FactoryError ? error.code : "tool_failed";
            output = `error: ${outcome}: ${error instanceof Error ? error.message : String(error)}`;
            options.onEvent({ type: "warning", code: outcome, message: output });
          }
          options.onEvent({ type: "tool_finished", tool: name, outcome });
          messages.push({ role: "tool", tool_call_id: call.id, content: output });
        }
      }
      throw new FactoryError({
        code: "provider_step_limit",
        message: `OpenRouter did not finish within ${maxSteps} steps`,
        details: { attemptId: task.attempt_id },
      });
    } finally {
      this.controllers.delete(task.attempt_id);
    }
  }

  async cancel(attemptId: string): Promise<void> {
    this.controllers.get(attemptId)?.abort();
  }

  private baseUrl(): string {
    return (this.options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  private fetchImpl(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  private async request(body: Record<string, unknown>, signal: AbortSignal): Promise<ChatResponse> {
    const response = await this.fetchImpl()(`${this.baseUrl()}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.options.apiKey}`,
        ...(this.options.appTitle ? { "x-title": this.options.appTitle } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new FactoryError({
        code: "provider_request_failed",
        message: `OpenRouter request failed with HTTP ${response.status}`,
        details: { status: response.status, body: detail.slice(0, 2000) },
      });
    }
    return await response.json() as ChatResponse;
  }
}

function toChatTool(tool: ToolDefinition) {
  return { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}

function systemPrompt(tools: ToolDefinition[]): string {
  const names = tools.map((tool) => tool.name).join(", ");
  return [
    "You are a factory agent. Work only inside the workspace through the tools the Core offers you.",
    tools.length > 0
      ? `Available tools: ${names}. Use them to inspect and change the workspace; never guess the content of a file.`
      : "You have no tools. Answer from the task description alone.",
    "Never commit, push, merge or open pull requests; the Core owns every state transition.",
    "When the work is done, answer with a single JSON object and nothing else.",
    "Required fields: schema_version=1, attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work.",
  ].join("\n");
}

function hashInput(value: string): string {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
