import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCodeProvider } from "../src/agents/claude-code-provider.js";
import { CodexProvider } from "../src/agents/codex-provider.js";
import { OpenRouterProvider } from "../src/agents/openrouter-provider.js";
import type { AgentEvent } from "../src/agents/provider.js";
import { executeWorkspaceTool, toolsForContext } from "../src/agents/workspace-tools.js";
import type { TaskEnvelope } from "../src/contracts/generated/task-envelope.js";
import { createTestWorkspace } from "./helpers/workspace.js";

const headSha = "a".repeat(40);

function task(workspace: string, overrides: Partial<TaskEnvelope> = {}): TaskEnvelope {
  return {
    schema_version: 1,
    task_id: "task-1",
    run_id: "run-1",
    attempt_id: "attempt-1",
    role: "build",
    project: { id: "p", name: "p", repository: { owner: "o", name: "n", remote: "https://github.com/o/n" } },
    work_item: { id: "w", github_issue_number: 1, title: "t", body: "", acceptance_criteria: ["c"] },
    base_sha: headSha,
    workspace_path: workspace,
    allowed_tools: ["read", "write", "shell"],
    context_policy: {
      allow_source: true,
      allow_diff: true,
      allow_builder_summary: true,
      allow_external_docs: true,
      allowed_paths: ["."],
    },
    constraints: {},
    inputs: {},
    budget: { max_seconds: 30 },
    ...overrides,
  } as TaskEnvelope;
}

function attemptJson(attemptId = "attempt-1"): string {
  return JSON.stringify({
    schema_version: 1,
    attempt_id: attemptId,
    status: "completed",
    head_sha: headSha,
    summary: "Done",
    artifacts: [],
    checks: [],
    findings: [],
    uncertainties: [],
    remaining_work: [],
  });
}

function collector(): { events: AgentEvent[]; onEvent: (event: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, onEvent: (event) => events.push(event) };
}

describe("ClaudeCodeProvider", () => {
  it("runs the CLI with the tools the task allows and reads its structured result", async () => {
    const workspace = await createTestWorkspace();
    try {
      const calls: Array<{ args: string[]; cwd: string }> = [];
      const provider = new ClaudeCodeProvider({
        model: "sonnet",
        executor: async (args, options) => {
          calls.push({ args, cwd: options.cwd });
          return {
            stdout: JSON.stringify({
              type: "result",
              subtype: "success",
              result: attemptJson(),
              total_cost_usd: 0.25,
              usage: { input_tokens: 10, output_tokens: 4 },
            }),
            stderr: "",
          };
        },
      });
      const { events, onEvent } = collector();
      const result = await provider.execute(task(workspace.root), { signal: new AbortController().signal, onEvent });

      expect(result.summary).toBe("Done");
      expect(calls[0]!.cwd).toBe(workspace.root);
      expect(calls[0]!.args).toEqual([
        "-p", expect.stringContaining("attempt-1"),
        "--output-format", "json",
        "--model", "sonnet",
        "--permission-mode", "acceptEdits",
        "--allowedTools", "Read,Glob,Grep,Write,Edit,Bash",
      ]);
      expect(events).toContainEqual({ type: "usage", inputTokens: 10, outputTokens: 4, cost: 0.25 });
      expect((await provider.discoverModels())[0]!.capabilities.browser).toBe(false);
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps a read-only task read-only and refuses an error result", async () => {
    const workspace = await createTestWorkspace();
    try {
      let args: string[] = [];
      const provider = new ClaudeCodeProvider({
        model: "sonnet",
        executor: async (received) => {
          args = received;
          return { stdout: JSON.stringify({ type: "result", is_error: true, result: "rate limited" }), stderr: "" };
        },
      });
      const readOnly = task(workspace.root, { allowed_tools: ["read"] });
      await expect(provider.execute(readOnly, { signal: new AbortController().signal, onEvent: () => undefined }))
        .rejects.toMatchObject({ code: "provider_execution_failed" });
      expect(args).toContain("--allowedTools");
      expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep");
      expect(args).not.toContain("Write");
    } finally {
      await workspace.cleanup();
    }
  });

  it("declares the browser capability only with a configured MCP server", async () => {
    const provider = new ClaudeCodeProvider({ model: "sonnet", mcpConfig: '{"mcpServers":{"browser":{}}}', executor: async () => ({ stdout: "{}", stderr: "" }) });
    expect((await provider.discoverModels())[0]!.capabilities.browser).toBe(true);
  });
});

describe("CodexProvider", () => {
  it("reads the last agent message of the JSON stream and reports usage", async () => {
    const workspace = await createTestWorkspace();
    try {
      let args: string[] = [];
      const provider = new CodexProvider({
        model: "gpt-5-codex",
        executor: async (received) => {
          args = received;
          return {
            stdout: [
              JSON.stringify({ type: "thread.started", thread_id: "t" }),
              JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "thinking out loud" } }),
              JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: attemptJson() } }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 6 } }),
            ].join("\n"),
            stderr: "",
          };
        },
      });
      const { events, onEvent } = collector();
      const result = await provider.execute(task(workspace.root), { signal: new AbortController().signal, onEvent });
      expect(result.attempt_id).toBe("attempt-1");
      expect(args.slice(0, 7)).toEqual(["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "workspace-write", "--model"]);
      expect(events).toContainEqual({ type: "usage", inputTokens: 20, outputTokens: 6 });
    } finally {
      await workspace.cleanup();
    }
  });

  it("runs a read-only sandbox for a task that may not write, and fails on a failed turn", async () => {
    const workspace = await createTestWorkspace();
    try {
      let args: string[] = [];
      const provider = new CodexProvider({
        model: "gpt-5-codex",
        executor: async (received) => {
          args = received;
          return { stdout: JSON.stringify({ type: "turn.failed", error: { message: "sandbox denied" } }), stderr: "" };
        },
      });
      await expect(provider.execute(task(workspace.root, { allowed_tools: ["read"] }), { signal: new AbortController().signal, onEvent: () => undefined }))
        .rejects.toMatchObject({ code: "provider_execution_failed" });
      expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    } finally {
      await workspace.cleanup();
    }
  });

  it("reports an empty answer instead of inventing one", async () => {
    const workspace = await createTestWorkspace();
    try {
      const provider = new CodexProvider({
        model: "gpt-5-codex",
        executor: async () => ({ stdout: JSON.stringify({ type: "thread.started" }), stderr: "" }),
      });
      await expect(provider.execute(task(workspace.root), { signal: new AbortController().signal, onEvent: () => undefined }))
        .rejects.toMatchObject({ code: "provider_output_empty" });
    } finally {
      await workspace.cleanup();
    }
  });
});

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

function fakeOpenRouter(responses: Array<{ status?: number; body: unknown }>) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    requests.push({ url, headers, body });
    const next = responses[Math.min(requests.length - 1, responses.length - 1)]!;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

function toolCall(name: string, args: Record<string, unknown>) {
  return { id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

describe("OpenRouterProvider", () => {
  it("drives the workspace through the Core tools and returns the final attempt", async () => {
    const workspace = await createTestWorkspace();
    try {
      const { requests, fetchImpl } = fakeOpenRouter([
        { body: { choices: [{ message: { role: "assistant", tool_calls: [toolCall("write_file", { path: "src/answer.txt", content: "42\n" })] } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } },
        { body: { choices: [{ message: { role: "assistant", content: attemptJson() } }] } },
      ]);
      const provider = new OpenRouterProvider({ model: "qwen/qwen3", apiKey: "key", fetch: fetchImpl });
      const { events, onEvent } = collector();
      const result = await provider.execute(task(workspace.root), { signal: new AbortController().signal, onEvent });

      expect(result.summary).toBe("Done");
      expect(await readFile(resolve(workspace.root, "src/answer.txt"), "utf8")).toBe("42\n");
      expect(requests[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(requests[0]!.headers.authorization).toBe("Bearer key");
      expect(requests[0]!.body.tools.map((tool: { function: { name: string } }) => tool.function.name))
        .toEqual(["list_files", "read_file", "write_file", "run_shell"]);
      expect(requests[1]!.body.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("Wrote 3 bytes") });
      expect(events.some((event) => event.type === "tool_started")).toBe(true);
      expect(events).toContainEqual({ type: "usage", inputTokens: 5, outputTokens: 2 });
    } finally {
      await workspace.cleanup();
    }
  });

  it("answers a refused tool call with an error and never writes outside the workspace", async () => {
    const workspace = await createTestWorkspace();
    try {
      const outside = resolve(workspace.root, "..", "escape.txt");
      const { requests, fetchImpl } = fakeOpenRouter([
        { body: { choices: [{ message: { tool_calls: [
          toolCall("write_file", { path: "../escape.txt", content: "x" }),
          toolCall("run_shell", { command: "git commit -m sneak" }),
          toolCall("read_file", { path: ".git/config" }),
        ] } }] } },
        { body: { choices: [{ message: { content: attemptJson() } }] } },
      ]);
      const provider = new OpenRouterProvider({ model: "qwen/qwen3", apiKey: "key", fetch: fetchImpl });
      const { events, onEvent } = collector();
      const result = await provider.execute(task(workspace.root), { signal: new AbortController().signal, onEvent });

      expect(result.status).toBe("completed");
      await expect(readFile(outside, "utf8")).rejects.toThrow();
      const toolMessages = requests[1]!.body.messages.filter((message: { role: string }) => message.role === "tool");
      expect(toolMessages.map((message: { content: string }) => message.content)).toEqual([
        expect.stringContaining("tool_path_outside_workspace"),
        expect.stringContaining("tool_command_forbidden"),
        expect.stringContaining("tool_path_forbidden"),
      ]);
      expect(events.filter((event) => event.type === "warning")).toHaveLength(3);
    } finally {
      await workspace.cleanup();
    }
  });

  it("stops at the step limit and surfaces a failed request", async () => {
    const workspace = await createTestWorkspace();
    try {
      const loop = fakeOpenRouter([{ body: { choices: [{ message: { tool_calls: [toolCall("list_files", {})] } }] } }]);
      const provider = new OpenRouterProvider({ model: "qwen/qwen3", apiKey: "key", fetch: loop.fetchImpl, maxSteps: 2 });
      await expect(provider.execute(task(workspace.root), { signal: new AbortController().signal, onEvent: () => undefined }))
        .rejects.toMatchObject({ code: "provider_step_limit" });
      expect(loop.requests).toHaveLength(2);

      const failing = fakeOpenRouter([{ status: 500, body: { error: "boom" } }]);
      const broken = new OpenRouterProvider({ model: "qwen/qwen3", apiKey: "key", fetch: failing.fetchImpl });
      await expect(broken.execute(task(workspace.root), { signal: new AbortController().signal, onEvent: () => undefined }))
        .rejects.toMatchObject({ code: "provider_request_failed" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("is unavailable without a credential and healthy with one", async () => {
    const withoutKey = new OpenRouterProvider({ model: "qwen/qwen3" });
    expect(await withoutKey.healthCheck()).toMatchObject({ status: "unavailable" });
    await expect(withoutKey.execute(task(process.cwd()), { signal: new AbortController().signal, onEvent: () => undefined }))
      .rejects.toMatchObject({ code: "provider_credential_missing" });

    const { fetchImpl } = fakeOpenRouter([{ body: { data: [] } }]);
    const withKey = new OpenRouterProvider({ model: "qwen/qwen3", apiKey: "key", fetch: fetchImpl });
    expect(await withKey.healthCheck()).toMatchObject({ status: "healthy" });
    expect(withoutKey.manifest()).toMatchObject({ id: "openrouter", capabilities: { github_write: false } });
  });
});

describe("workspace tools", () => {
  it("reads, writes and runs commands inside the workspace only", async () => {
    const workspace = await createTestWorkspace();
    try {
      const context = {
        workspacePath: workspace.root,
        allowedPaths: ["."],
        allowRead: true,
        allowWrite: true,
        allowShell: true,
      };
      expect(toolsForContext(context).map((tool) => tool.name)).toEqual(["list_files", "read_file", "write_file", "run_shell"]);
      expect(toolsForContext({ ...context, allowShell: false }).map((tool) => tool.name)).toEqual(["list_files", "read_file", "write_file"]);

      await executeWorkspaceTool("write_file", { path: "docs/guide.md", content: "# Guide\n" }, context);
      expect(await executeWorkspaceTool("read_file", { path: "docs/guide.md" }, context)).toBe("# Guide\n");
      expect(await executeWorkspaceTool("list_files", {}, context)).toBe("docs/\nfactory-home/");
      expect(await executeWorkspaceTool("run_shell", { command: "exit 3" }, context)).toContain("exit: 3");

      await expect(executeWorkspaceTool("read_file", { path: "../outside.txt" }, context))
        .rejects.toMatchObject({ code: "tool_path_outside_workspace" });
      await expect(executeWorkspaceTool("read_file", { path: ".git/config" }, context))
        .rejects.toMatchObject({ code: "tool_path_forbidden" });
      await expect(executeWorkspaceTool("write_file", { path: "x", content: 1 }, context))
        .rejects.toMatchObject({ code: "tool_argument_invalid" });
      await expect(executeWorkspaceTool("run_shell", { command: "git push origin main" }, context))
        .rejects.toMatchObject({ code: "tool_command_forbidden" });
      await expect(executeWorkspaceTool("teleport", {}, context)).rejects.toMatchObject({ code: "tool_unknown" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("respects the allowed paths and the tools the task forbids", async () => {
    const workspace = await createTestWorkspace();
    try {
      await mkdir(resolve(workspace.root, "docs"), { recursive: true });
      await writeFile(resolve(workspace.root, "docs/a.md"), "a\n");
      const context = {
        workspacePath: workspace.root,
        allowedPaths: ["docs"],
        allowRead: true,
        allowWrite: false,
        allowShell: false,
      };
      expect(await executeWorkspaceTool("read_file", { path: "docs/a.md" }, context)).toBe("a\n");
      await expect(executeWorkspaceTool("read_file", { path: "README.md" }, context))
        .rejects.toMatchObject({ code: "tool_path_forbidden" });
      await expect(executeWorkspaceTool("write_file", { path: "docs/b.md", content: "b" }, context))
        .rejects.toMatchObject({ code: "tool_not_allowed" });
      await expect(executeWorkspaceTool("run_shell", { command: "ls" }, context))
        .rejects.toMatchObject({ code: "tool_not_allowed" });
    } finally {
      await workspace.cleanup();
    }
  });
});
