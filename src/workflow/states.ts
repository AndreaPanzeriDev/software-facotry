export const RUN_STATES = [
  "preflight", "building", "qa", "review", "preview", "documentation",
  "local_approval", "test_integration", "test_verification", "master_pr",
  "awaiting_master_merge", "done", "waiting_input", "blocked", "paused",
  "cancelled", "failed",
] as const;

export type RunState = typeof RUN_STATES[number];
export type ResumableRunState = Exclude<RunState, "done" | "cancelled" | "failed">;
export type AttemptStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
