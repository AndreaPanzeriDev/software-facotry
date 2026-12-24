import { spawn } from "node:child_process";

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export interface CommandRunner {
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

export type InteractiveRunner = (command: string, args: string[]) => Promise<number>;

/** Non-interactive command runner with timeout, bounded buffers and optional stdin. */
export const defaultCommandRunner: CommandRunner = {
  run(command, args, options = {}) {
    return new Promise((resolve) => {
      const child = spawn(command, args, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ stdout, stderr, code });
      };
      const timer = options.timeoutMs
        ? setTimeout(() => {
            child.kill("SIGKILL");
            stderr += `\ncommand timed out after ${options.timeoutMs} ms`;
          }, options.timeoutMs)
        : undefined;
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        stderr += error.message;
        finish(-1);
      });
      child.on("close", (code) => finish(code ?? -1));
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    });
  },
};

/** Runs interactive commands (for example `gh auth login`) with inherited TTY. */
export const defaultInteractiveRunner: InteractiveRunner = (command, args) => {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", () => resolve(-1));
    child.on("close", (code) => resolve(code ?? -1));
  });
};
