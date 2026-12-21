import { FactoryError } from "../errors/factory-error.js";
import type { AdapterManifest, HealthResult } from "../agents/provider.js";
import type { EnvironmentDetection, EnvironmentProvider, PreparePreviewInput, PreviewHandle, PreviewStatus } from "./provider.js";

export interface ManualEnvironmentOptions {
  url: string;
  healthcheck: {
    path: string;
    expected_status: number;
    timeout_seconds: number;
  };
  fetch?: typeof fetch;
}

export class ManualEnvironment implements EnvironmentProvider {
  private readonly handles = new Map<string, PreviewHandle>();
  private readonly fetch: typeof fetch;

  constructor(private readonly options: ManualEnvironmentOptions) {
    this.fetch = options.fetch ?? fetch;
  }

  manifest(): AdapterManifest {
    return { id: "manual", version: "1.0.0", capabilities: { owns_processes: false } };
  }

  async detect(): Promise<EnvironmentDetection> {
    return { adapter: "manual", detail: "Preview is made available by the user through the existing project environment" };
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
      instructions: [
        `Open the feature worktree: ${input.worktreePath}`,
        "Start or update the application using the project's existing local environment.",
        `When ready, open ${this.options.url} and confirm the preview in the factory.`,
      ],
      ownedProcesses: [],
      evidence: [],
    };
    this.handles.set(previewId, handle);
    if (input.reuseRunning && await this.isHealthy()) handle.status = "ready";
    return handle;
  }

  async status(previewId: string): Promise<PreviewStatus> {
    const handle = this.handles.get(previewId);
    if (!handle) throw new FactoryError({ code: "preview_not_found", message: `Preview not found: ${previewId}` });
    return { previewId, status: handle.status };
  }

  async confirmReady(previewId: string): Promise<PreviewHandle> {
    const handle = this.handles.get(previewId);
    if (!handle) throw new FactoryError({ code: "preview_not_found", message: `Preview not found: ${previewId}` });
    if (handle.status !== "ready" && !(await this.isHealthy())) {
      throw new FactoryError({ code: "preview_not_ready", message: "The preview healthcheck has not passed" });
    }
    handle.status = "ready";
    return handle;
  }

  async cleanup(previewId: string): Promise<void> {
    this.handles.delete(previewId);
  }

  private async isHealthy(): Promise<boolean> {
    try {
      const url = new URL(this.options.healthcheck.path, this.options.url);
      const response = await this.fetch(url, {
        signal: AbortSignal.timeout(this.options.healthcheck.timeout_seconds * 1000),
      });
      return response.status === this.options.healthcheck.expected_status;
    } catch {
      return false;
    }
  }
}
