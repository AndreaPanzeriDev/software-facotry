import { resolve } from "node:path";
import type { PreviewExistingCommandConfig } from "../contracts/generated/preview-existing-command.js";
import type { PreviewStorybookConfig } from "../contracts/generated/preview-storybook.js";
import { BasePreviewEnvironment, type BaseEnvironmentOptions } from "./base-environment.js";
import type { ProcessLauncher } from "./process.js";
import type { PreparePreviewInput, PreviewHandle } from "./provider.js";

/** Runs the project's own command for the feature worktree. The started process belongs to the run. */
export class ExistingCommandEnvironment extends BasePreviewEnvironment {
  private readonly launcher: ProcessLauncher;

  constructor(
    private readonly config: PreviewExistingCommandConfig,
    options: BaseEnvironmentOptions & { launcher: ProcessLauncher },
  ) {
    super({
      ...options,
      startInstructions: options.startInstructions
        ?? config.start_instructions
        ?? [`Run \`${config.command.join(" ")}\` for the worktree.`],
    });
    this.launcher = options.launcher;
  }

  protected async start(input: PreparePreviewInput, handle: PreviewHandle): Promise<void> {
    const started = this.launcher.start(this.config.command, { cwd: resolve(input.worktreePath, this.config.cwd ?? ".") });
    this.registerOwned(handle.previewId, {
      processes: [{ type: "process", id: String(started.pid) }],
      stop: () => started.stop(),
    });
  }
}

/** Storybook preview: the project's Storybook command, with an optional ready path. */
export class StorybookEnvironment extends ExistingCommandEnvironment {
  constructor(
    config: PreviewStorybookConfig,
    options: BaseEnvironmentOptions & { launcher: ProcessLauncher },
  ) {
    super(
      {
        command: config.command,
        ...(config.cwd ? { cwd: config.cwd } : {}),
        ...(config.reuse_instructions ? { reuse_instructions: config.reuse_instructions } : {}),
        ...(config.start_timeout_seconds ? { start_timeout_seconds: config.start_timeout_seconds } : {}),
      },
      {
        ...options,
        adapter: "storybook",
        detail: "Storybook is started for the feature worktree with the project's own command",
        healthcheck: { ...options.healthcheck, path: config.ready_path ?? options.healthcheck.path },
      },
    );
  }
}
