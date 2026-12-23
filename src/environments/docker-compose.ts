import { FactoryError } from "../errors/factory-error.js";
import type { PreviewDockerComposeConfig } from "../contracts/generated/preview-docker-compose.js";
import { BasePreviewEnvironment, type BaseEnvironmentOptions } from "./base-environment.js";
import type { CommandRunner } from "./process.js";
import type { PreparePreviewInput, PreviewHandle } from "./provider.js";

function projectName(runId: string): string {
  return `factory-${runId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56)}`;
}

/**
 * Docker Compose preview. The factory only starts and stops a Compose project it
 * created for the run; a configured, shared project is never touched.
 */
export class DockerComposeEnvironment extends BasePreviewEnvironment {
  private readonly runner: CommandRunner;

  constructor(
    private readonly config: PreviewDockerComposeConfig,
    options: BaseEnvironmentOptions & { runner: CommandRunner },
  ) {
    super({
      ...options,
      startInstructions: options.startInstructions
        ?? [`Run \`docker compose up -d ${config.service}\` for the worktree.`],
    });
    this.runner = options.runner;
  }

  protected async start(input: PreparePreviewInput, handle: PreviewHandle): Promise<void> {
    if (this.config.project_name) {
      throw new FactoryError({
        code: "environment_not_startable",
        message: "A shared Compose project is never started or stopped by the factory",
        details: { project: this.config.project_name },
      });
    }
    const name = projectName(input.runId);
    const file = this.config.compose_file ? ["-f", this.config.compose_file] : [];
    const timeoutMs = (this.options.startTimeoutSeconds ?? 300) * 1000;
    await this.runner.run(
      ["docker", "compose", ...file, "-p", name, "up", "-d", ...(this.config.up_args ?? []), this.config.service],
      { cwd: input.worktreePath, timeoutMs },
    );
    this.registerOwned(handle.previewId, {
      processes: [{ type: "compose_project", id: name }],
      stop: async () => {
        await this.runner.run(
          ["docker", "compose", ...file, "-p", name, "down", ...(this.config.down_args ?? [])],
          { cwd: input.worktreePath, timeoutMs },
        );
      },
    });
  }
}
