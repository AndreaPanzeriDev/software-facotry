import { OpenRouterProvider } from "../agents/openrouter-provider.js";

const CRITERION = "The file answer.txt contains the text 42";

interface ToolCallSpec {
  name: string;
  args: Record<string, unknown>;
}

interface Step {
  toolCalls?: ToolCallSpec[];
  final?: (input: { attemptId: string; headSha: string; toolOutputs: string[] }) => Record<string, unknown>;
}

const ROLE_IDS: Record<string, string> = {
  "factory-build": "build",
  "factory-qa": "qa",
  "factory-security-review": "security_review",
  "factory-review": "review",
};

function steps(role: string): Step[] {
  const attempt = (
    attemptId: string,
    headSha: string,
    summary: string,
    result: Record<string, unknown>,
  ): Record<string, unknown> => ({
    schema_version: 1,
    attempt_id: attemptId,
    status: "completed",
    head_sha: headSha,
    summary,
    artifacts: [],
    checks: [],
    findings: [],
    uncertainties: [],
    remaining_work: [],
    result,
  });

  switch (role) {
    case "build":
      return [
        { toolCalls: [{ name: "write_file", args: { path: "answer.txt", content: "42\n" } }] },
        {
          final: ({ attemptId, headSha }) => attempt(attemptId, headSha, "Scripted build", {
            implementation_summary: "Created answer.txt with the required content",
            acceptance_claims: [{ criterion: CRITERION, implementation: "answer.txt", evidence: ["answer.txt:1"] }],
            decisions: [],
          }),
        },
      ];
    case "qa":
      return [
        { toolCalls: [{ name: "run_shell", args: { command: "cat answer.txt" } }] },
        {
          final: ({ attemptId, headSha }) => attempt(attemptId, headSha, "Scripted qa", {
            acceptance_results: [{ criterion: CRITERION, status: "passed", tests: ["cat answer.txt"], evidence: ["answer.txt:1"] }],
            test_gaps: [],
          }),
        },
      ];
    case "security_review":
      return [
        { toolCalls: [{ name: "run_shell", args: { command: "git rev-parse HEAD~1" } }] },
        {
          final: ({ attemptId, headSha, toolOutputs }) => attempt(attemptId, headSha, "Scripted security review", {
            scope: { base_sha: extractSha(toolOutputs.at(-1) ?? "") ?? headSha, head_sha: headSha, files_reviewed: ["answer.txt"] },
            findings: [],
          }),
        },
      ];
    case "review":
      return [
        { toolCalls: [{ name: "run_shell", args: { command: "cat answer.txt" } }] },
        {
          final: ({ attemptId, headSha }) => attempt(attemptId, headSha, "Scripted review", {
            hypotheses: [{ statement: "answer.txt contains 42", verdict: "confirmed", evidence: ["answer.txt:1"] }],
            prior_findings: [],
            findings: [],
            verification: [{ command: "cat answer.txt", result: "passed", evidence: "42" }],
            conclusion: "approved",
          }),
        },
      ];
    default:
      throw new Error(`The scripted HTTP agent has no behaviour for role ${role}`);
  }
}

function extractSha(output: string): string | undefined {
  return /[a-f0-9]{40}/.exec(output)?.[0];
}

export interface ScriptedOpenRouter {
  provider: OpenRouterProvider;
  requests: Array<{ role: string; tools: string[] }>;
}

/**
 * A conforming agent driven through the HTTP provider: the model answers only
 * with tool calls and a final JSON object, and the Core executes every tool.
 * It proves the provider-independent path under the real orchestrator.
 */
export function createScriptedOpenRouterProvider(): ScriptedOpenRouter {
  const requests: Array<{ role: string; tools: string[] }> = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/models")) return Response.json({ data: [] });
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role: string; content?: string | null; tool_calls?: unknown[] }>;
      tools?: Array<{ function: { name: string } }>;
    };
    const messages = body.messages ?? [];
    const prompt = messages.find((message) => message.role === "user")?.content ?? "";
    const role = roleOf(prompt);
    requests.push({ role, tools: (body.tools ?? []).map((tool) => tool.function.name) });

    const attemptId = /attempt_id must be ([A-Za-z0-9_-]+)/.exec(prompt)?.[1];
    const headSha = /head_sha must be ([a-f0-9]{40})/.exec(prompt)?.[1];
    if (!attemptId || !headSha) {
      throw new Error(`The scripted HTTP agent cannot read the contract from the prompt of ${role}`);
    }
    const toolOutputs = messages.filter((message) => message.role === "tool").map((message) => message.content ?? "");
    const completedSteps = messages.filter((message) => message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0).length;
    const plan = steps(role);
    const step = plan[Math.min(completedSteps, plan.length - 1)]!;

    if (step.toolCalls) {
      return Response.json({
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: step.toolCalls.map((call, index) => ({
              id: `call-${completedSteps}-${index}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          },
        }],
      });
    }
    return Response.json({
      choices: [{ message: { role: "assistant", content: JSON.stringify(step.final!({ attemptId, headSha, toolOutputs })) } }],
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    });
  }) as unknown as typeof fetch;

  return {
    provider: new OpenRouterProvider({ model: "scripted-http", apiKey: "scripted", fetch: fetchImpl }),
    requests,
  };
}

function roleOf(prompt: string): string {
  const id = /## Role contract — (factory-[a-z-]+)/.exec(prompt)?.[1];
  const role = id ? ROLE_IDS[id] : undefined;
  if (!role) throw new Error(`The scripted HTTP agent cannot identify the role in the prompt: ${prompt.slice(0, 120)}`);
  return role;
}
