import { FactoryError } from "../errors/factory-error.js";
import type { AgentProvider } from "../agents/provider.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AnalysisService } from "../analysis/analysis-service.js";
import type { QuestionService } from "../questions/index.js";
import type { BuildService } from "../build/build-service.js";
import type { DocumentationVerifier } from "../gates/documentation.js";
import type { VerificationCommand } from "../gates/verification.js";
import type { ReleaseService } from "../gates/release-service.js";
import type { GitRepository } from "../git/git-repository.js";
import type { HumanGateService } from "../environments/human-gate-service.js";
import type { PreviewService } from "../environments/preview-service.js";
import type { RunRecord, RunRepository } from "../persistence/runs.js";
import type { WorkRepository } from "../persistence/work.js";
import type { QaService } from "../qa/qa-service.js";
import type { ReviewService } from "../review/review-service.js";
import type { RunState } from "../workflow/states.js";
import type { WorkflowService } from "../workflow/service.js";

export type StopReason = "human_gate" | "completed" | "changes_requested" | "unverified" | "waiting" | "input_required" | "failed";

export interface AdvanceError {
  code: string;
  message: string;
  details?: Readonly<Record<string, unknown>>;
}

export interface AdvanceResult {
  state: RunState;
  stop: StopReason;
  detail?: string;
  /** Structured cause of a failure, so a live run can be diagnosed without re-reading logs. */
  error?: AdvanceError;
  steps: string[];
}

export interface DocumentationLane {
  executeDocumentation(input: {
    runId: string;
    project: TaskEnvelope["project"];
    previewUrl: string;
    providers: { user: AgentProvider; technical: AgentProvider; review: AgentProvider };
  }): Promise<{ status: "approved" | "changes_requested" | "unverified"; reasons: string[] }>;
}

export interface RunOrchestratorOptions {
  project: TaskEnvelope["project"];
  providers: {
    build: AgentProvider;
    qa: AgentProvider;
    security: AgentProvider;
    review: AgentProvider;
    docs?: { user: AgentProvider; technical: AgentProvider; review: AgentProvider };
  };
  models?: { build?: string; qa?: string; security?: string; review?: string };
  preview: { reuseRunning: boolean; startIfNeeded: boolean };
  previewUrl?: string;
  testIntegration: { mode: "pull_request" | "direct_merge"; autoMerge: boolean };
  verificationCommands: VerificationCommand[];
  documentation: DocumentationVerifier;
  documentationService?: DocumentationLane;
  maxSteps?: number;
  /** Total attempts allowed per lane when a failure is marked retryable (default 1 = no retry). */
  maxAttemptsPerRole?: number;
  /** Pre-build analysis lane. When omitted, runs go straight to build. */
  analysisProvider?: { provider: AgentProvider; model?: string };
  maxQuestionRounds?: number;
  /** Base delay between retries; defaults to a short exponential backoff capped at 5 seconds. */
  retryDelayMs?: number;
}

/**
 * Drives one run through the deterministic lanes until it reaches a human gate, a
 * waiting state, a bounce or a failure. It never merges production and never
 * approves anything on the user's behalf.
 */
export class RunOrchestrator {
  constructor(
    private readonly repository: RunRepository,
    private readonly work: WorkRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
    private readonly services: {
      build: BuildService;
      qa: QaService;
      review: ReviewService;
      previews: PreviewService;
      gates: HumanGateService;
      release: ReleaseService;
      analysis?: AnalysisService;
      questions?: QuestionService;
    },
    private readonly options: RunOrchestratorOptions,
  ) {}

  async advance(runId: string, maxStepsOverride?: number): Promise<AdvanceResult> {
    const steps: string[] = [];
    const maxSteps = maxStepsOverride ?? this.options.maxSteps ?? 20;
    const maxAttempts = Math.max(1, this.options.maxAttemptsPerRole ?? 1);
    const retries = new Map<RunState, number>();
    for (let step = 0; step < maxSteps; step += 1) {
      const run = this.repository.getRun(runId);
      const worktreePath = this.git.worktreePathFor(run.id);
      const state = run.state;
      try {
        switch (run.state) {
          case "building": {
            if (this.services.analysis && this.options.analysisProvider && !run.analysisCompleted) {
              const analysis = await this.services.analysis.executeAnalysis({
                runId,
                provider: this.options.analysisProvider.provider,
                project: this.options.project,
                ...(this.options.analysisProvider.model ? { model: this.options.analysisProvider.model } : {}),
              });
              if (analysis.status === "needs_input") {
                return this.pauseForQuestions(runId, "analysis", analysis.questions, analysis.context, steps);
              }
              steps.push("analysis");
              retries.delete(state);
              continue;
            }
            const buildOutcome = await this.services.build.executeBuild({
              runId,
              provider: this.options.providers.build,
              project: this.options.project,
              ...(this.options.models?.build ? { model: this.options.models.build } : {}),
            });
            if (buildOutcome.status === "needs_input") {
              return this.pauseForQuestions(runId, "build", buildOutcome.questions, buildOutcome.result.summary, steps);
            }
            steps.push("build");
            break;
          }
          case "qa": {
            const outcome = await this.services.qa.executeQa({
              runId,
              qaProvider: this.options.providers.qa,
              securityProvider: this.options.providers.security,
              project: this.options.project,
              ...(this.options.models?.qa ? { model: this.options.models.qa } : {}),
              ...(this.options.models?.security ? { securityModel: this.options.models.security } : {}),
            });
            if (outcome.status !== "passed") {
              return this.stop(runId, outcome.status === "changes_requested" ? "changes_requested" : "unverified", outcome.reasons.join("; "), steps);
            }
            steps.push("qa");
            break;
          }
          case "review": {
            const outcome = await this.services.review.executeReview({
              runId,
              provider: this.options.providers.review,
              project: this.options.project,
              ...(this.options.models?.review ? { model: this.options.models.review } : {}),
            });
            if (outcome.status !== "approved") {
              return this.stop(runId, outcome.status === "changes_requested" ? "changes_requested" : "unverified", outcome.reasons.join("; "), steps);
            }
            steps.push("review");
            break;
          }
          case "preview": {
            const headSha = this.requireHead(run);
            const handle = await this.services.previews.prepare({
              runId,
              headSha,
              worktreePath,
              reuseRunning: this.options.preview.reuseRunning,
              startIfNeeded: this.options.preview.startIfNeeded,
            });
            if (handle.ownedProcesses.length === 0) {
              return this.stop(runId, "waiting", "the environment must be pointed at the worktree and confirmed", steps);
            }
            await this.services.previews.confirmReady(runId, headSha);
            steps.push("preview");
            break;
          }
          case "documentation": {
            const headSha = this.requireHead(run);
            const docsProviders = this.options.providers.docs;
            if (this.options.documentationService && this.options.previewUrl && docsProviders) {
              const outcome = await this.options.documentationService.executeDocumentation({
                runId,
                project: this.options.project,
                previewUrl: this.options.previewUrl,
                providers: docsProviders,
              });
              if (outcome.status !== "approved") {
                return this.stop(runId, outcome.status === "changes_requested" ? "changes_requested" : "unverified", outcome.reasons.join("; "), steps);
              }
              steps.push("documentation");
              break;
            }
            const docs = await this.options.documentation.assess(runId, headSha);
            if (!docs.user || !docs.technical || docs.visualEvidence === "missing") {
              return this.stop(runId, "waiting", docs.reason ?? "documentation is not complete", steps);
            }
            this.workflow.dispatch("DOCS_REVIEW_PASSED", runId, { headSha });
            steps.push("documentation");
            break;
          }
          case "local_approval":
            return this.stop(runId, "human_gate", "awaiting local approval", steps);
          case "test_integration": {
            const item = this.work.getWorkItem(run.workItemId);
            const result = await this.services.release.integrateTest({
              runId,
              featureWorktreePath: worktreePath,
              mode: this.options.testIntegration.mode,
              autoMerge: this.options.testIntegration.autoMerge,
              title: item.title,
              body: item.body,
            });
            if (result.status === "waiting") return this.stop(runId, "waiting", "the test pull request awaits a merge", steps);
            steps.push("test_integration");
            break;
          }
          case "test_verification": {
            const result = await this.services.release.verifyTest({ runId, featureWorktreePath: worktreePath, commands: this.options.verificationCommands });
            if (!result.passed) return this.stop(runId, "changes_requested", "verification on the test branch failed", steps);
            steps.push("test_verification");
            break;
          }
          case "master_pr": {
            const item = this.work.getWorkItem(run.workItemId);
            const result = await this.services.release.openMasterPr({
              runId,
              featureWorktreePath: worktreePath,
              commands: this.options.verificationCommands,
              title: item.title,
              body: item.body,
            });
            if (result.status !== "ready") return this.stop(runId, "changes_requested", "verification for the production pull request failed", steps);
            steps.push("master_pr");
            break;
          }
          case "awaiting_master_merge":
            return this.stop(runId, "human_gate", "awaiting a human merge on the production branch", steps);
          case "done":
            return this.stop(runId, "completed", undefined, steps);
          case "waiting_input":
          case "blocked":
          case "paused":
          case "preflight":
            return this.stop(runId, "waiting", `run is ${run.state}`, steps);
          case "cancelled":
          case "failed":
            return this.stop(runId, "failed", `run is ${run.state}`, steps);
        }
        retries.delete(state);
      } catch (error) {
        if (error instanceof FactoryError && error.retryable && maxAttempts > 1) {
          const used = retries.get(state) ?? 0;
          if (used + 1 < maxAttempts) {
            const next = used + 1;
            retries.set(state, next);
            const delay = this.retryDelay(error, next);
            if (delay > 0) await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delay));
            continue;
          }
        }
        if (error instanceof FactoryError) {
          return this.stop(runId, "failed", `${error.code}: ${error.message}`, steps, {
            code: error.code,
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        return this.stop(runId, "failed", message, steps, { code: "unknown_error", message });
      }
    }
    return this.stop(runId, "waiting", "step limit reached", steps);
  }

  approveLocal(input: { runId: string; actorId: string; approvalId: string }): RunRecord {
    const run = this.repository.getRun(input.runId);
    return this.services.gates.approveLocal({
      runId: input.runId,
      headSha: this.requireHead(run),
      approvalId: input.approvalId,
      actorId: input.actorId,
    });
  }

  private requireHead(run: RunRecord): string {
    if (!run.headSha) throw new FactoryError({ code: "head_missing", message: "The run has no HEAD" });
    return run.headSha;
  }

  private retryDelay(error: FactoryError, retry: number): number {
    const base = this.options.retryDelayMs ?? Math.min(250 * 2 ** (retry - 1), 5_000);
    const hinted = error.details?.retryAfterMs;
    if (typeof hinted === "number" && hinted > 0) return Math.min(hinted, base);
    return base;
  }

  private pauseForQuestions(
    runId: string,
    roleLabel: string,
    questions: NonNullable<AttemptResult["questions"]>,
    context: string,
    steps: string[],
  ): AdvanceResult {
    const maxRounds = Math.max(1, this.options.maxQuestionRounds ?? 12);
    if (this.services.questions) {
      if (this.services.questions.repository.countForRun(runId) >= maxRounds) {
        return this.stop(runId, "waiting", `Clarification round limit (${maxRounds}) reached; review the issue and continue the run`, steps);
      }
      const batch = this.services.questions.createForRun(this.repository.getRun(runId), roleLabel, questions, context);
      this.workflow.waitForInput(runId, `${roleLabel} questions (${batch.id})`);
      return this.stop(runId, "input_required", `awaiting human answers to ${batch.questions.length} question(s) in ${roleLabel}`, steps);
    }
    this.workflow.waitForInput(runId, `${roleLabel} needs human input`);
    return this.stop(runId, "input_required", `${roleLabel} needs human input`, steps);
  }

  private stop(runId: string, stop: StopReason, detail: string | undefined, steps: string[], error?: AdvanceError): AdvanceResult {
    return {
      state: this.repository.getRun(runId).state,
      stop,
      steps,
      ...(detail ? { detail } : {}),
      ...(error ? { error } : {}),
    };
  }
}
