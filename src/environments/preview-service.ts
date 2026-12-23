import { createHash } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import type { RunRepository } from "../persistence/runs.js";
import type { WorkflowService } from "../workflow/service.js";
import type { EnvironmentProvider, PreviewHandle } from "./provider.js";

export class PreviewService {
  private readonly previews = new Map<string, PreviewHandle>();

  constructor(
    private readonly repository: RunRepository,
    private readonly workflow: WorkflowService,
    private readonly environment: EnvironmentProvider,
  ) {}

  async prepare(input: { runId: string; headSha: string; worktreePath: string; reuseRunning?: boolean; startIfNeeded?: boolean }): Promise<PreviewHandle> {
    const key = this.key(input.runId, input.headSha);
    const existing = this.previews.get(key);
    if (existing) return existing;
    const run = this.repository.getRun(input.runId);
    if (run.state !== "preview") {
      throw new FactoryError({ code: "invalid_preview_state", message: `Preview can only start from the preview state, not ${run.state}` });
    }
    if (run.headSha !== input.headSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Preview HEAD does not match the run HEAD" });
    }
    const preview = await this.environment.prepare({
      runId: input.runId,
      headSha: input.headSha,
      worktreePath: input.worktreePath,
      reuseRunning: input.reuseRunning ?? true,
      startIfNeeded: input.startIfNeeded ?? false,
    });
    this.previews.set(key, preview);
    return preview;
  }

  async confirmReady(runId: string, headSha: string): Promise<PreviewHandle> {
    const key = this.key(runId, headSha);
    const preview = this.previews.get(key);
    if (!preview) throw new FactoryError({ code: "preview_not_found", message: "Preview has not been prepared" });
    if (this.repository.getRun(runId).headSha !== headSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Preview HEAD changed before confirmation" });
    }
    const ready = await this.environment.confirmReady(preview.previewId);
    if (this.repository.getRun(runId).state === "documentation") return ready;
    const contentHash = createHash("sha256").update(`${ready.runId}:${ready.headSha}:${ready.url ?? "manual"}`).digest("hex");
    this.repository.database.transaction(() => {
      this.repository.recordEvidence({
        id: `evidence-${ready.previewId}`,
        runId,
        type: "report",
        uri: ready.url ?? `manual://${ready.previewId}`,
        sha256: contentHash,
        headSha,
        mediaType: "text/uri-list",
        privacy: "local",
        metadata: { previewId: ready.previewId, status: ready.status },
      });
      this.workflow.dispatch("PREVIEW_READY", runId, { headSha });
    })();
    return ready;
  }

  /**
   * Reconfirms the preview for a run already waiting at local approval, for instance
   * when HEAD moved after the last confirmation. The state stays local_approval; only
   * preview evidence for the current HEAD is recorded after the healthcheck passes.
   */
  async confirmAtApproval(input: { runId: string; headSha: string; worktreePath: string; reuseRunning?: boolean; startIfNeeded?: boolean }): Promise<PreviewHandle> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "local_approval") {
      throw new FactoryError({ code: "invalid_preview_state", message: `Preview can only be reconfirmed at local approval, not ${run.state}` });
    }
    if (run.headSha !== input.headSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Preview HEAD changed before confirmation" });
    }
    const preview = await this.environment.prepare({
      runId: input.runId,
      headSha: input.headSha,
      worktreePath: input.worktreePath,
      reuseRunning: input.reuseRunning ?? true,
      startIfNeeded: input.startIfNeeded ?? false,
    });
    const ready = await this.environment.confirmReady(preview.previewId);
    this.previews.set(this.key(input.runId, input.headSha), ready);
    const id = `evidence-preview-${input.runId}-${input.headSha.slice(0, 12)}`;
    if (!this.repository.hasEvidence(id)) {
      const contentHash = createHash("sha256").update(`${ready.runId}:${ready.headSha}:${ready.url ?? "manual"}`).digest("hex");
      this.repository.recordEvidence({
        id,
        runId: input.runId,
        type: "report",
        uri: ready.url ?? `manual://${ready.previewId}`,
        sha256: contentHash,
        headSha: input.headSha,
        mediaType: "text/uri-list",
        privacy: "local",
        metadata: { previewId: ready.previewId, status: ready.status, reconfirmedAtApproval: true },
      });
    }
    return ready;
  }

  isReady(runId: string, headSha: string): boolean {
    if (this.previews.get(this.key(runId, headSha))?.status === "ready") return true;
    return this.repository.hasEvidence(`evidence-preview-${runId}-${headSha.slice(0, 12)}`);
  }

  async cleanup(runId: string, headSha: string): Promise<void> {
    const key = this.key(runId, headSha);
    const preview = this.previews.get(key);
    if (!preview) return;
    await this.environment.cleanup(preview.previewId);
    this.previews.delete(key);
  }

  private key(runId: string, headSha: string): string {
    return `${runId}:${headSha}`;
  }
}
