import { FactoryError } from "../errors/factory-error.js";
import type { RunRecord, RunRepository } from "../persistence/runs.js";
import type { RunState } from "./states.js";
import { TRANSITIONS, type WorkflowEvent } from "./transitions.js";

export interface WorkflowInput {
  headSha?: string;
  approvalId?: string;
  actorId?: string;
  actorType?: "user" | "github";
  testMergeSha?: string;
  verifiedRemote?: boolean;
  verificationPassed?: boolean;
  prNumber?: number;
  prUrl?: string;
  mergeCommitSha?: string;
  verifiedOnMaster?: boolean;
  reason?: string;
}

function requireCondition(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new FactoryError({ code, message });
}

export class WorkflowService {
  constructor(private readonly repository: RunRepository) {}

  getRun(runId: string): RunRecord {
    return this.repository.getRun(runId);
  }

  dispatch(event: WorkflowEvent, runId: string, input: WorkflowInput = {}): RunRecord {
    const transition = TRANSITIONS[event];
    const run = this.repository.getRun(runId);
    if (run.state !== transition.from) {
      throw new FactoryError({
        code: "invalid_transition",
        message: `${event} is not allowed from ${run.state}`,
      });
    }

    this.validateGate(event, run, input);
    return this.repository.database.transaction(() => {
      if (event === "LOCAL_APPROVED") {
        this.repository.recordApproval({
          id: input.approvalId!,
          runId,
          kind: "local",
          headSha: run.headSha!,
          actorId: input.actorId!,
          actorType: input.actorType ?? "user",
          decision: "approved",
        });
      }
      if (event === "MASTER_MERGED") {
        this.repository.recordApproval({
          id: input.approvalId!,
          runId,
          kind: "master",
          headSha: run.headSha!,
          actorId: input.actorId!,
          actorType: input.actorType ?? "github",
          decision: "approved",
        });
      }
      return this.repository.transitionRun({
        runId,
        expectedState: transition.from,
        eventType: event,
        toState: transition.to,
        ...(event === "BUILD_COMPLETED" ? { headSha: input.headSha } : {}),
        payload: input,
        ...(input.testMergeSha ? { testMergeSha: input.testMergeSha } : {}),
        ...(input.prNumber ? { masterPrNumber: input.prNumber, masterPrUrl: input.prUrl } : {}),
        ...(input.mergeCommitSha ? { mergeCommitSha: input.mergeCommitSha } : {}),
      });
    })();
  }

  private validateGate(event: WorkflowEvent, run: RunRecord, input: WorkflowInput): void {
    if (event !== "PREFLIGHT_PASSED" && event !== "BUILD_COMPLETED") {
      requireCondition(run.headSha, "head_missing", `${event} requires a HEAD SHA`);
      if (input.headSha) {
        requireCondition(input.headSha === run.headSha, "head_mismatch", "Input HEAD does not match the run HEAD");
      }
    }
    if (event === "BUILD_COMPLETED") {
      requireCondition(input.headSha && /^[a-f0-9]{40}$/.test(input.headSha), "invalid_head_sha", "Build completion requires a valid HEAD SHA");
    }
    if (event === "LOCAL_APPROVED") {
      requireCondition(input.approvalId, "approval_id_required", "Local approval requires an ID");
      requireCondition(input.actorId, "approval_actor_required", "Local approval requires a human actor");
      requireCondition((input.actorType ?? "user") === "user", "approval_actor_invalid", "Local approval must come from a user");
    }
    if (event === "TEST_INTEGRATED") {
      requireCondition(input.testMergeSha && /^[a-f0-9]{40}$/.test(input.testMergeSha), "test_merge_sha_required", "Test integration requires a merge SHA");
      requireCondition(input.verifiedRemote === true, "test_merge_unverified", "The test merge must be confirmed on the remote branch");
    }
    if (event === "TEST_PASSED") {
      requireCondition(input.verificationPassed === true, "test_verification_required", "Test verification must pass before opening the master PR");
    }
    if (event === "MASTER_PR_READY") {
      requireCondition(input.prNumber && input.prNumber > 0, "master_pr_required", "A master PR number is required");
      requireCondition(input.prUrl, "master_pr_required", "A master PR URL is required");
    }
    if (event === "MASTER_MERGED") {
      requireCondition(input.approvalId, "approval_id_required", "Master merge approval requires an ID");
      requireCondition(input.actorId, "approval_actor_required", "Master merge requires an actor");
      requireCondition(input.mergeCommitSha && /^[a-f0-9]{40}$/.test(input.mergeCommitSha), "merge_commit_required", "A valid merge commit is required");
      requireCondition(input.verifiedOnMaster === true, "master_merge_unverified", "Done requires a merge commit verified on master");
    }
  }

  /** Sends a Review result back to QA without losing HEAD or history. */
  bounceToQa(runId: string, input: { headSha: string; reason: string; payload?: unknown }): RunRecord {
    const run = this.repository.getRun(runId);
    if (run.state !== "review") {
      throw new FactoryError({ code: "invalid_transition", message: `Cannot request QA changes from ${run.state}` });
    }
    requireCondition(run.headSha, "head_missing", "A HEAD SHA is required");
    requireCondition(input.headSha === run.headSha, "head_mismatch", "Input HEAD does not match the run HEAD");
    return this.repository.transitionRun({
      runId,
      expectedState: "review",
      eventType: "QA_CHANGES_REQUESTED",
      toState: "qa",
      payload: { reason: input.reason, ...(typeof input.payload === "object" && input.payload !== null ? input.payload : {}) },
    });
  }

  /** Sends a QA or Review result back to Build without losing HEAD or history. */
  bounceToBuild(runId: string, input: { headSha: string; reason: string; payload?: unknown }): RunRecord {
    const run = this.repository.getRun(runId);
    if (run.state !== "qa" && run.state !== "review") {
      throw new FactoryError({ code: "invalid_transition", message: `Cannot request build changes from ${run.state}` });
    }
    requireCondition(run.headSha, "head_missing", "A HEAD SHA is required");
    requireCondition(input.headSha === run.headSha, "head_mismatch", "Input HEAD does not match the run HEAD");
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "CHANGES_REQUESTED",
      toState: "building",
      payload: { reason: input.reason, ...(typeof input.payload === "object" && input.payload !== null ? input.payload : {}) },
    });
  }

  /** Records a documentation-only commit made by the Core while the run stays in documentation. */
  registerDocumentationCommit(runId: string, input: { headSha: string; paths: string[] }): RunRecord {
    const run = this.repository.getRun(runId);
    if (run.state !== "documentation") {
      throw new FactoryError({ code: "invalid_transition", message: `Documentation commits are only allowed in documentation, not ${run.state}` });
    }
    requireCondition(/^[a-f0-9]{40}$/.test(input.headSha), "invalid_head_sha", "A valid HEAD SHA is required");
    requireCondition(input.paths.length > 0, "documentation_paths_required", "A documentation commit needs at least one path");
    return this.repository.transitionRun({
      runId,
      expectedState: "documentation",
      eventType: "DOCUMENTATION_COMMITTED",
      toState: "documentation",
      headSha: input.headSha,
      payload: { paths: input.paths, previousHeadSha: run.headSha },
    });
  }

  waitForInput(runId: string, reason: string): RunRecord {
    const run = this.repository.getRun(runId);
    this.assertCanEnterControlState(run.state);
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "INPUT_REQUIRED",
      toState: "waiting_input",
      resumeState: run.state,
      payload: { reason },
    });
  }

  resolveInput(runId: string, extraPayload: Record<string, unknown> = {}): RunRecord {
    const run = this.repository.getRun(runId);
    requireCondition(run.state === "waiting_input" && run.resumeState, "invalid_resume_state", "Run is not waiting for input");
    return this.repository.transitionRun({
      runId,
      expectedState: "waiting_input",
      eventType: "INPUT_RESOLVED",
      toState: run.resumeState,
      payload: extraPayload,
    });
  }

  pause(runId: string, reason?: string): RunRecord {
    const run = this.repository.getRun(runId);
    this.assertCanEnterControlState(run.state);
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "PAUSE_REQUESTED",
      toState: "paused",
      resumeState: run.state,
      payload: { reason },
    });
  }

  resume(runId: string): RunRecord {
    const run = this.repository.getRun(runId);
    requireCondition(run.state === "paused" && run.resumeState, "invalid_resume_state", "Run is not paused");
    return this.repository.transitionRun({
      runId,
      expectedState: "paused",
      eventType: "RESUME_REQUESTED",
      toState: run.resumeState,
      payload: {},
    });
  }

  block(runId: string, reason: string): RunRecord {
    const run = this.repository.getRun(runId);
    this.assertCanEnterControlState(run.state);
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "RUN_BLOCKED",
      toState: "blocked",
      resumeState: run.state,
      payload: { reason },
    });
  }

  unblock(runId: string): RunRecord {
    const run = this.repository.getRun(runId);
    requireCondition(run.state === "blocked" && run.resumeState, "invalid_resume_state", "Run is not blocked");
    return this.repository.transitionRun({
      runId,
      expectedState: "blocked",
      eventType: "RUN_UNBLOCKED",
      toState: run.resumeState,
      payload: {},
    });
  }

  cancel(runId: string, reason?: string): RunRecord {
    const run = this.repository.getRun(runId);
    this.assertNotTerminal(run.state);
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "RUN_CANCELLED",
      toState: "cancelled",
      payload: { reason },
    });
  }

  fail(runId: string, reason: string): RunRecord {
    const run = this.repository.getRun(runId);
    this.assertNotTerminal(run.state);
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "RUN_FAILED",
      toState: "failed",
      payload: { reason },
    });
  }

  registerHeadChange(runId: string, headSha: string): RunRecord {
    requireCondition(/^[a-f0-9]{40}$/.test(headSha), "invalid_head_sha", "A valid HEAD SHA is required");
    const run = this.repository.getRun(runId);
    this.assertNotTerminal(run.state);
    if (run.headSha === headSha) return run;
    const toState = run.state === "preflight" || run.state === "building" ? run.state : "qa";
    return this.repository.transitionRun({
      runId,
      expectedState: run.state,
      eventType: "HEAD_CHANGED",
      toState,
      headSha,
      payload: { previousHeadSha: run.headSha, headSha },
    });
  }

  private assertCanEnterControlState(state: RunState): void {
    this.assertNotTerminal(state);
    if (["waiting_input", "paused", "blocked"].includes(state)) {
      throw new FactoryError({ code: "invalid_control_state", message: `Cannot enter another control state from ${state}` });
    }
  }

  private assertNotTerminal(state: RunState): void {
    if (["done", "cancelled", "failed"].includes(state)) {
      throw new FactoryError({ code: "run_terminal", message: `Run is terminal in state ${state}` });
    }
  }
}
