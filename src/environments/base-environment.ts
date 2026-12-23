import { FactoryError } from "../errors/factory-error.js";
import type { AdapterManifest, HealthResult } from "../agents/provider.js";
import { checkHealth, waitForHealth, type HealthcheckConfig } from "./health.js";
import type { EnvironmentDetection, EnvironmentProvider, PreparePreviewInput, PreviewHandle, PreviewStatus } from "./provider.js";

export interface BaseEnvironmentOptions {
  adapter: string;
  detail: string;
  url: string;
  healthcheck: HealthcheckConfig;
  stopPolicy: "only_owned" | "never";
  fetch?: typeof fetch;
  reuseInstructions?: string[];
  startInstructions?: string[];
  startTimeoutSeconds?: number;
}

interface OwnedResources {
  processes: Array<{ type: string; id: string }>;
  stop(): Promise<void>;
}

/**
 * Shared behaviour for environments that may reuse an already running instance or
 * start one owned by the run. It never touches resources it does not own.
 */
export abstract class BasePreviewEnvironment implements EnvironmentProvider {
  protected readonly handles = new Map<string, PreviewHandle>();
  private readonly owned = new Map<string, OwnedResources>();
  private readonly fetchImpl: typeof fetch;

  constructor(protected readonly options: BaseEnvironmentOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  manifest(): AdapterManifest {
    return { id: this.options.adapter, version: "1.0.0", capabilities: { owns_processes: true } };
  }

  async detect(): Promise<EnvironmentDetection> {
    return { adapter: this.options.adapter, detail: this.options.detail };
  }

  async validate(): Promise<HealthResult> {
    const checks = [
      { id: "http_url", status: /^https?:\/\//.test(this.options.url) ? "passed" as const : "failed" as const },
      { id: "health_path", status: this.options.healthcheck.path.startsWith("/") ? "passed" as const : "failed" as const },
    ];
    return { status: checks.every((check) => check.status === "passed") ? "healthy" : "unavailable", checks };
  }

  async prepare(input: PreparePreviewInput): Promise<PreviewHandle> {
    const previewId = `preview-${input.runId}-${input.headSha.slice(0, 12)}`;
    const existing = this.handles.get(previewId);
    if (existing) return existing;

    const handle: PreviewHandle = {
      previewId,
      runId: input.runId,
      headSha: input.headSha,
      status: "waiting_user",
      url: this.options.url,
      instructions: [`Open the feature worktree: ${input.worktreePath}`],
      ownedProcesses: [],
      evidence: [],
    };
    this.handles.set(previewId, handle);

    const healthy = await checkHealth(this.options.url, this.options.healthcheck, this.fetchImpl);
    if (input.reuseRunning && healthy) {
      handle.instructions = [
        `An environment is already running at ${this.options.url}.`,
        `Make it serve the feature worktree: ${input.worktreePath}`,
        ...(this.options.reuseInstructions ?? []),
        "Confirm the preview in the factory when the change is visible.",
      ];
      return handle;
    }
    if (!input.startIfNeeded) {
      handle.instructions = [
        ...this.startInstructions(input),
        `Wait until ${this.options.url} is healthy, then confirm the preview in the factory.`,
      ];
      return handle;
    }

    try {
      await this.start(input, handle);
    } catch (error) {
      await this.cleanup(previewId);
      throw error;
    }
    const ready = await waitForHealth(
      this.options.url,
      this.options.healthcheck,
      this.fetchImpl,
      (this.options.startTimeoutSeconds ?? 120) * 1000,
    );
    if (!ready) {
      await this.cleanup(previewId);
      throw new FactoryError({
        code: "preview_start_failed",
        message: `The started environment did not become healthy at ${this.options.url}`,
      });
    }
    handle.status = "ready";
    handle.ownedProcesses = this.owned.get(previewId)?.processes ?? [];
    handle.instructions = [`Open ${this.options.url} and confirm the preview in the factory.`];
    return handle;
  }

  async status(previewId: string): Promise<PreviewStatus> {
    const handle = this.requireHandle(previewId);
    return { previewId, status: handle.status };
  }

  async confirmReady(previewId: string): Promise<PreviewHandle> {
    const handle = this.requireHandle(previewId);
    if (!(await checkHealth(this.options.url, this.options.healthcheck, this.fetchImpl))) {
      throw new FactoryError({ code: "preview_not_ready", message: "The preview healthcheck has not passed" });
    }
    handle.status = "ready";
    handle.ownedProcesses = this.owned.get(previewId)?.processes ?? [];
    return handle;
  }

  async cleanup(previewId: string): Promise<void> {
    const owned = this.owned.get(previewId);
    if (owned && this.options.stopPolicy === "only_owned") await owned.stop();
    this.owned.delete(previewId);
    this.handles.delete(previewId);
  }

  /** Starts an instance owned by the run and registers what must be stopped on cleanup. */
  protected abstract start(input: PreparePreviewInput, handle: PreviewHandle): Promise<void>;

  protected registerOwned(previewId: string, resources: OwnedResources): void {
    this.owned.set(previewId, resources);
  }

  protected startInstructions(input: PreparePreviewInput): string[] {
    return this.options.startInstructions ?? [`Start the project environment for the worktree: ${input.worktreePath}`];
  }

  private requireHandle(previewId: string): PreviewHandle {
    const handle = this.handles.get(previewId);
    if (!handle) throw new FactoryError({ code: "preview_not_found", message: `Preview not found: ${previewId}` });
    return handle;
  }
}
