import { FactoryError } from "../errors/factory-error.js";
import { SchemaValidator } from "../contracts/schema-validator.js";
import type { ProjectConfig } from "../contracts/generated/project-config.js";
import type { PreviewDockerComposeConfig } from "../contracts/generated/preview-docker-compose.js";
import type { PreviewExistingCommandConfig } from "../contracts/generated/preview-existing-command.js";
import type { PreviewKubernetesConfig } from "../contracts/generated/preview-kubernetes.js";
import type { PreviewStorybookConfig } from "../contracts/generated/preview-storybook.js";
import { DockerComposeEnvironment } from "./docker-compose.js";
import { ExistingCommandEnvironment, StorybookEnvironment } from "./existing-command.js";
import { KubernetesEnvironment } from "./kubernetes.js";
import { ManualEnvironment } from "./manual-environment.js";
import { defaultCommandRunner, defaultLauncher, type CommandRunner, type ProcessLauncher } from "./process.js";
import type { BaseEnvironmentOptions } from "./base-environment.js";
import type { EnvironmentProvider } from "./provider.js";

export interface EnvironmentDependencies {
  fetch?: typeof fetch;
  launcher?: ProcessLauncher;
  runner?: CommandRunner;
  validator?: SchemaValidator;
}

const SCHEMAS = {
  manual: null,
  existing_command: "preview-existing-command.schema.json",
  docker_compose: "preview-docker-compose.schema.json",
  kubernetes: "preview-kubernetes.schema.json",
  storybook: "preview-storybook.schema.json",
} as const;

type Adapter = keyof typeof SCHEMAS;

function isAdapter(value: string): value is Adapter {
  return value in SCHEMAS;
}

/** Builds the preview environment described by the project configuration. */
export async function createEnvironment(
  preview: ProjectConfig["preview"],
  dependencies: EnvironmentDependencies = {},
): Promise<EnvironmentProvider> {
  if (!isAdapter(preview.adapter)) {
    throw new FactoryError({ code: "environment_adapter_unknown", message: `Unknown preview adapter: ${preview.adapter}` });
  }
  if (preview.adapter === "manual") {
    return new ManualEnvironment({
      url: preview.url,
      healthcheck: preview.healthcheck,
      ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
    });
  }
  const validator = dependencies.validator ?? await SchemaValidator.create();
  let config: unknown;
  try {
    config = validator.validate(SCHEMAS[preview.adapter], preview.config);
  } catch (error) {
    throw new FactoryError({
      code: "environment_config_invalid",
      message: `Preview configuration for ${preview.adapter} is invalid`,
      ...(error instanceof FactoryError ? { details: error.details ?? {} } : {}),
      cause: error,
    });
  }

  const base: BaseEnvironmentOptions = {
    adapter: preview.adapter,
    detail: `${preview.adapter} preview for the feature worktree`,
    url: preview.url,
    healthcheck: preview.healthcheck,
    stopPolicy: preview.stop_policy,
    ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
  };
  const settings = config as { start_timeout_seconds?: number; reuse_instructions?: string[] };
  if (settings.start_timeout_seconds) base.startTimeoutSeconds = settings.start_timeout_seconds;
  if (settings.reuse_instructions) base.reuseInstructions = settings.reuse_instructions;

  switch (preview.adapter) {
    case "existing_command":
      return new ExistingCommandEnvironment(config as PreviewExistingCommandConfig, {
        ...base,
        launcher: dependencies.launcher ?? defaultLauncher,
      });
    case "storybook":
      return new StorybookEnvironment(config as PreviewStorybookConfig, {
        ...base,
        launcher: dependencies.launcher ?? defaultLauncher,
      });
    case "docker_compose":
      return new DockerComposeEnvironment(config as PreviewDockerComposeConfig, {
        ...base,
        runner: dependencies.runner ?? defaultCommandRunner,
      });
    case "kubernetes":
      return new KubernetesEnvironment(config as PreviewKubernetesConfig, {
        ...base,
        runner: dependencies.runner ?? defaultCommandRunner,
      });
  }
}
