import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { GitRepository } from "../git/git-repository.js";

const execFileAsync = promisify(execFile);

export interface VerificationCommand {
  id: string;
  command: string;
  timeout_seconds: number;
}

export interface VerificationResult {
  passed: boolean;
  results: Array<{
    id: string;
    command: string;
    passed: boolean;
    logPath: string;
  }>;
}

export class VerificationRunner {
  constructor(private readonly artifactsRoot: string) {}

  async run(input: {
    git: GitRepository;
    worktreePath: string;
    runId: string;
    stage: "test_verification" | "master_pr" | "review";
    commands: VerificationCommand[];
  }): Promise<VerificationResult> {
    const results: VerificationResult["results"] = [];
    for (const command of input.commands) {
      const logPath = resolve(this.artifactsRoot, input.runId, input.stage, `${command.id}.log`);
      await mkdir(resolve(logPath, ".."), { recursive: true });
      let output = "";
      let passed = true;
      try {
        const result = await execFileAsync("/bin/sh", ["-c", command.command], {
          cwd: input.worktreePath,
          timeout: command.timeout_seconds * 1000,
          maxBuffer: 10 * 1024 * 1024,
        });
        output = `$ ${command.command}\n${result.stdout}${result.stderr}`;
      } catch (error) {
        passed = false;
        const failure = error as { stdout?: string; stderr?: string; message?: string };
        output = `$ ${command.command}\n${failure.stdout ?? ""}${failure.stderr ?? ""}${failure.message ?? ""}`;
      }
      await writeFile(logPath, output, "utf8");
      results.push({ id: command.id, command: command.command, passed, logPath });
      if (!passed) break;
    }
    return { passed: results.every((result) => result.passed), results };
  }

  async cleanup(git: GitRepository, worktreePath: string): Promise<void> {
    await git.removeWorktree(worktreePath);
  }
}
