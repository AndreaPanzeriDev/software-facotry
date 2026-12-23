import type { PreflightResult } from "../contracts/generated/preflight-result.js";
import type { WorkItemRecord } from "../persistence/work.js";

export interface PreflightInput {
  workItem: WorkItemRecord;
  hasActiveRun: boolean;
  blockers: Array<{ id: string; closed: boolean }>;
  verificationCommands: string[];
  productionBranch: string;
  testBranch: string;
}

/** Deterministic gate checks performed before a run may be created. */
export function runPreflight(input: PreflightInput): PreflightResult {
  const checks: Array<{ id: string; status: "passed" | "failed" | "skipped"; detail?: string }> = [];
  const add = (id: string, status: "passed" | "failed" | "skipped", detail?: string): void => {
    checks.push({ id, status, ...(detail ? { detail } : {}) });
  };

  add("issue_created", input.workItem.githubIssueNumber !== null ? "passed" : "failed",
    input.workItem.githubIssueNumber !== null ? `Issue #${input.workItem.githubIssueNumber}` : "The work item has no GitHub issue");
  add("acceptance_criteria_present", input.workItem.acceptanceCriteria.length > 0 ? "passed" : "failed",
    input.workItem.acceptanceCriteria.length > 0 ? undefined : "No acceptance criteria");
  add("ready_authorized", input.workItem.readyAuthorizedAt !== null ? "passed" : "failed",
    input.workItem.readyAuthorizedAt !== null ? undefined : "Ready has not been explicitly authorized");
  add("no_active_run", input.hasActiveRun ? "failed" : "passed", input.hasActiveRun ? "Another run is active for this work item" : undefined);
  const openBlockers = input.blockers.filter((blocker) => !blocker.closed).map((blocker) => blocker.id);
  add("blockers_resolved", openBlockers.length === 0 ? "passed" : "failed", openBlockers.length ? `Open blockers: ${openBlockers.join(", ")}` : undefined);
  add("verification_commands_configured", input.verificationCommands.length > 0 ? "passed" : "failed",
    input.verificationCommands.length > 0 ? undefined : "No verification commands configured");
  add("branches_distinct", input.productionBranch !== input.testBranch ? "passed" : "failed");

  return {
    status: checks.every((check) => check.status !== "failed") ? "passed" : "failed",
    checks: checks as PreflightResult["checks"],
  };
}
