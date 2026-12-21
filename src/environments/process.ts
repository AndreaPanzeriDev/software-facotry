import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface StartedProcess {
  pid: number;
  stop(): Promise<void>;
}

/** Starts a long-running process owned by the run. No shell is involved. */
export interface ProcessLauncher {
  start(args: string[], options: { cwd: string }): StartedProcess;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

/** Runs a one-shot command owned by the run. No shell is involved. */
export interface CommandRunner {
  run(args: string[], options: { cwd: string; timeoutMs?: number }): Promise<CommandResult>;
}

export const defaultLauncher: ProcessLauncher = {
  start(args, options) {
    const child = spawn(args[0]!, args.slice(1), { cwd: options.cwd, detached: true, stdio: "ignore" });
    if (child.pid === undefined) throw new Error(`Unable to start ${args[0]}`);
    const pid = child.pid;
    return {
      pid,
      stop: async () => {
        const alive = (): boolean => {
          try {
            process.kill(-pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        if (!alive()) return;
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (alive()) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // the process group already exited
          }
        }
      },
    };
  },
};

export const defaultCommandRunner: CommandRunner = {
  async run(args, options) {
    const { stdout, stderr } = await execFileAsync(args[0]!, args.slice(1), {
      cwd: options.cwd,
      ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout, stderr };
  },
};
