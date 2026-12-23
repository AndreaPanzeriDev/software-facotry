import type { PreviewKubernetesConfig } from "../contracts/generated/preview-kubernetes.js";
import { BasePreviewEnvironment, type BaseEnvironmentOptions } from "./base-environment.js";
import type { CommandRunner } from "./process.js";
import type { PreparePreviewInput, PreviewHandle } from "./provider.js";

/**
 * Kubernetes preview. Context and namespace are always passed explicitly, so the
 * current kubectl context is never changed, and teardown runs only the configured
 * down command for the same context and namespace.
 */
export class KubernetesEnvironment extends BasePreviewEnvironment {
  private readonly runner: CommandRunner;

  constructor(
    private readonly config: PreviewKubernetesConfig,
    options: BaseEnvironmentOptions & { runner: CommandRunner },
  ) {
    super({
      ...options,
      startInstructions: options.startInstructions
        ?? [`Apply the preview with \`kubectl ${config.up_command.join(" ")}\` in ${config.context}/${config.namespace}.`],
    });
    this.runner = options.runner;
  }

  protected async start(input: PreparePreviewInput, handle: PreviewHandle): Promise<void> {
    const prefix = ["kubectl", "--context", this.config.context, "--namespace", this.config.namespace];
    const timeoutMs = (this.options.startTimeoutSeconds ?? 600) * 1000;
    await this.runner.run([...prefix, ...this.config.up_command], { cwd: input.worktreePath, timeoutMs });
    const down = this.config.down_command;
    this.registerOwned(handle.previewId, {
      processes: [{ type: "kubernetes", id: `${this.config.context}/${this.config.namespace}` }],
      stop: async () => {
        if (!down) return;
        await this.runner.run([...prefix, ...down], { cwd: input.worktreePath, timeoutMs });
      },
    });
  }
}
