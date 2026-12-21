import { FactoryError } from "../errors/factory-error.js";
import type { RunRecord, RunRepository } from "../persistence/runs.js";
import type { WorkflowService } from "../workflow/service.js";
import type { PreviewService } from "./preview-service.js";

export class HumanGateService {
  constructor(
    private readonly repository: RunRepository,
    private readonly workflow: WorkflowService,
    private readonly previews: PreviewService,
  ) {}

  approveLocal(input: {
    runId: string;
    headSha: string;
    approvalId: string;
    actorId: string;
    feedback?: string;
  }): RunRecord {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "local_approval") {
      throw new FactoryError({ code: "invalid_approval_state", message: `Local approval is not allowed from ${run.state}` });
    }
    if (run.headSha !== input.headSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Approval HEAD does not match the run HEAD" });
    }
    if (!this.previews.isReady(input.runId, input.headSha)) {
      throw new FactoryError({ code: "preview_not_ready", message: "Local approval requires a ready preview" });
    }
    return this.workflow.dispatch("LOCAL_APPROVED", input.runId, {
      approvalId: input.approvalId,
      actorId: input.actorId,
      actorType: "user",
      headSha: input.headSha,
    });
  }

  rejectLocal(input: {
    runId: string;
    headSha: string;
    approvalId: string;
    actorId: string;
    feedback: string;
  }): RunRecord {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "local_approval") {
      throw new FactoryError({ code: "invalid_approval_state", message: `Local rejection is not allowed from ${run.state}` });
    }
    if (run.headSha !== input.headSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Rejection HEAD does not match the run HEAD" });
    }
    return this.repository.database.transaction(() => {
      this.repository.recordApproval({
        id: input.approvalId,
        runId: input.runId,
        kind: "local",
        headSha: input.headSha,
        actorId: input.actorId,
        actorType: "user",
        decision: "rejected",
        feedback: input.feedback,
      });
      return this.repository.transitionRun({
        runId: input.runId,
        expectedState: "local_approval",
        eventType: "LOCAL_REJECTED",
        toState: "building",
        payload: { feedback: input.feedback },
      });
    })();
  }
}
