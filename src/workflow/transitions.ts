import type { RunState } from "./states.js";

export interface TransitionDefinition {
  event: string;
  from: RunState;
  to: RunState;
}

export const TRANSITIONS = {
  PREFLIGHT_PASSED: { event: "PREFLIGHT_PASSED", from: "preflight", to: "building" },
  BUILD_COMPLETED: { event: "BUILD_COMPLETED", from: "building", to: "qa" },
  QA_PASSED: { event: "QA_PASSED", from: "qa", to: "review" },
  REVIEW_PASSED: { event: "REVIEW_PASSED", from: "review", to: "preview" },
  PREVIEW_READY: { event: "PREVIEW_READY", from: "preview", to: "documentation" },
  DOCS_REVIEW_PASSED: { event: "DOCS_REVIEW_PASSED", from: "documentation", to: "local_approval" },
  LOCAL_APPROVED: { event: "LOCAL_APPROVED", from: "local_approval", to: "test_integration" },
  TEST_INTEGRATED: { event: "TEST_INTEGRATED", from: "test_integration", to: "test_verification" },
  TEST_PASSED: { event: "TEST_PASSED", from: "test_verification", to: "master_pr" },
  MASTER_PR_READY: { event: "MASTER_PR_READY", from: "master_pr", to: "awaiting_master_merge" },
  MASTER_MERGED: { event: "MASTER_MERGED", from: "awaiting_master_merge", to: "done" },
} as const satisfies Record<string, TransitionDefinition>;

export type WorkflowEvent = keyof typeof TRANSITIONS;
