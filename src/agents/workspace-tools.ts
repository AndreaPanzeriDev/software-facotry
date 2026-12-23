import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { FactoryError } from "../errors/factory-error.js";

const execFileAsync = promisify(execFile);

export interface WorkspaceToolContext {
  workspacePath: string;
  allowedPaths: string[];
  allowRead: boolean;
  allowWrite: boolean;
  allowShell: boolean;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  shellTimeoutMs?: number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const WORKSPACE_TOOLS: Record<"list_files" | "read_file" | "write_file" | "run_shell", ToolDefinition> = {
  list_files: {
    name: "list_files",
    description: "List the entries of a directory inside the workspace. Directories end with a slash.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory relative to the workspace; defaults to the workspace root" } },
      additionalProperties: false,
    },
  },
  read_file: {
    name: "read_file",
    description: "Read a UTF-8 text file inside the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File relative to the workspace" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  write_file: {
    name: "write_file",
    description: "Create or replace a UTF-8 text file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File relative to the workspace" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  run_shell: {
    name: "run_shell",
    description: "Run a shell command in the workspace. Git commands that change history or remotes are refused.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

const FORBIDDEN_COMMANDS = /\bgit\s+(?:commit|merge|push|rebase|cherry-pick|revert|tag|reset\s+--hard|checkout\s+-b|switch\s+-c)\b|\bgh\s+pr\s+(?:merge|create|close)\b/;

/** Tools the Core is willing to execute for a task, given the tools the task allows. */
export function toolsForContext(context: WorkspaceToolContext): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  if (context.allowRead) tools.push(WORKSPACE_TOOLS.list_files, WORKSPACE_TOOLS.read_file);
  if (context.allowWrite) tools.push(WORKSPACE_TOOLS.write_file);
  if (context.allowShell) tools.push(WORKSPACE_TOOLS.run_shell);
  return tools;
}

export function resolveWorkspacePath(context: WorkspaceToolContext, path: unknown): string {
  if (typeof path !== "string" || path.trim() === "") {
    throw new FactoryError({ code: "tool_argument_invalid", message: "A path is required" });
  }
  const workspace = resolve(context.workspacePath);
  const target = isAbsolute(path) ? resolve(path) : resolve(workspace, path);
  const rel = relative(workspace, target);
  if (rel === "" ? false : rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new FactoryError({ code: "tool_path_outside_workspace", message: `Path escapes the workspace: ${path}` });
  }
  if (rel.split(sep).includes(".git")) {
    throw new FactoryError({ code: "tool_path_forbidden", message: `The .git directory is not accessible: ${path}` });
  }
  const allowed = context.allowedPaths.length > 0 ? context.allowedPaths : ["."];
  const permitted = allowed.some((entry) => {
    const root = resolve(workspace, entry);
    return target === root || target.startsWith(root + sep);
  });
  if (!permitted) {
    throw new FactoryError({ code: "tool_path_forbidden", message: `Path is outside the allowed paths: ${path}`, details: { allowed } });
  }
  return target;
}

function truncate(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  return `${buffer.subarray(0, maxBytes).toString("utf8")}\n[truncated after ${maxBytes} bytes]`;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new FactoryError({ code: "tool_argument_invalid", message: `${field} must be a string` });
  }
  return value;
}

/** Executes one tool call on behalf of a model. Every refusal is a contract error, never a silent no-op. */
export async function executeWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  context: WorkspaceToolContext,
): Promise<string> {
  const maxOutputBytes = context.maxOutputBytes ?? 256 * 1024;
  switch (name) {
    case "list_files": {
      if (!context.allowRead) throw new FactoryError({ code: "tool_not_allowed", message: "Reading is not allowed for this task" });
      const target = args.path === undefined ? resolve(context.workspacePath) : resolveWorkspacePath(context, args.path);
      const entries = await readdir(target, { withFileTypes: true });
      return truncate(entries.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).sort().join("\n"), maxOutputBytes);
    }
    case "read_file": {
      if (!context.allowRead) throw new FactoryError({ code: "tool_not_allowed", message: "Reading is not allowed for this task" });
      const target = resolveWorkspacePath(context, args.path);
      return truncate(await readFile(target, "utf8"), maxOutputBytes);
    }
    case "write_file": {
      if (!context.allowWrite) throw new FactoryError({ code: "tool_not_allowed", message: "Writing is not allowed for this task" });
      const target = resolveWorkspacePath(context, args.path);
      const content = requireString(args.content, "content");
      await mkdir(resolve(target, ".."), { recursive: true });
      await writeFile(target, content, "utf8");
      return `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${relative(resolve(context.workspacePath), target)}`;
    }
    case "run_shell": {
      if (!context.allowShell) throw new FactoryError({ code: "tool_not_allowed", message: "The shell is not allowed for this task" });
      const command = requireString(args.command, "command");
      if (FORBIDDEN_COMMANDS.test(command)) {
        throw new FactoryError({ code: "tool_command_forbidden", message: "Agents never commit, push, merge or open pull requests", details: { command } });
      }
      try {
        const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", command], {
          cwd: resolve(context.workspacePath),
          timeout: context.shellTimeoutMs ?? 120_000,
          maxBuffer: maxOutputBytes * 4,
          ...(context.signal ? { signal: context.signal } : {}),
        });
        return truncate(`exit: 0\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`, maxOutputBytes);
      } catch (error) {
        const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
        const output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim();
        return truncate(`exit: ${typeof failure.code === "number" ? failure.code : "error"}\n${output || (failure.message ?? "command failed")}`, maxOutputBytes);
      }
    }
    default:
      throw new FactoryError({ code: "tool_unknown", message: `Unknown tool: ${name}` });
  }
}
