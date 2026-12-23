import type { AdapterManifest, HealthResult } from "../agents/provider.js";
import type { EvidenceRef } from "../contracts/generated/evidence-ref.js";

export interface EnvironmentDetection {
  adapter: string;
  detail: string;
}

export interface PreviewHandle {
  previewId: string;
  runId: string;
  headSha: string;
  status: "ready" | "starting" | "waiting_user";
  url?: string;
  instructions: string[];
  ownedProcesses: Array<{ type: string; id: string }>;
  evidence: EvidenceRef[];
}

export interface PreviewStatus {
  previewId: string;
  status: "ready" | "starting" | "waiting_user" | "unavailable";
  detail?: string;
}

export interface PreparePreviewInput {
  runId: string;
  headSha: string;
  worktreePath: string;
  reuseRunning: boolean;
  startIfNeeded: boolean;
}

export interface EnvironmentProvider {
  manifest(): AdapterManifest;
  detect(): Promise<EnvironmentDetection>;
  validate(): Promise<HealthResult>;
  prepare(input: PreparePreviewInput): Promise<PreviewHandle>;
  status(previewId: string): Promise<PreviewStatus>;
  confirmReady(previewId: string): Promise<PreviewHandle>;
  cleanup(previewId: string): Promise<void>;
}
