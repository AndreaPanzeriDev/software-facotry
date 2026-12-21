import type { CommandRunner, ProcessLauncher, StartedProcess } from "../../src/environments/index.js";

export class FakeLauncher implements ProcessLauncher {
  readonly started: Array<{ args: string[]; cwd: string }> = [];
  readonly stopped: number[] = [];
  private pid = 1000;

  start(args: string[], options: { cwd: string }): StartedProcess {
    this.started.push({ args, cwd: options.cwd });
    const pid = ++this.pid;
    return { pid, stop: async () => { this.stopped.push(pid); } };
  }
}

export class FakeRunner implements CommandRunner {
  readonly calls: string[][] = [];

  async run(args: string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push(args);
    return { stdout: "", stderr: "" };
  }
}

export function fakeFetch(statuses: (attempt: number) => number) {
  const urls: string[] = [];
  let attempts = 0;
  const impl = async (input: unknown) => {
    urls.push(String(input));
    attempts += 1;
    return new Response(null, { status: statuses(attempts) });
  };
  return { impl: impl as unknown as typeof fetch, urls };
}
