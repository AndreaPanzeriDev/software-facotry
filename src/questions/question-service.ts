import { randomUUID } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import { InputRequestRepository, type InputRequestRecord, type OpenInputRequestView, type QuestionAnswer, type QuestionItem } from "../persistence/input-requests.js";
import type { FactoryDatabase } from "../persistence/database.js";
import type { RunRecord } from "../persistence/runs.js";
import type { WorkflowService } from "../workflow/service.js";

export interface QuestionPromptInput {
  question: string;
  context?: string;
  recommended_answer?: string;
  options?: string[];
}

export function formatClarificationHistory(batches: InputRequestRecord[]): string {
  const answered = batches.filter((batch) => batch.answers && batch.answers.length > 0);
  if (answered.length === 0) return "";
  const lines: string[] = [];
  for (const batch of answered.slice(-20)) {
    lines.push(`Round ${batch.round} (${batch.role}):`);
    for (const question of batch.questions) {
      const answer = batch.answers?.find((entry) => entry.questionId === question.id)?.answer ?? "";
      lines.push(`- Q (${question.id}): ${question.question}`);
      lines.push(`  A: ${answer}`);
    }
  }
  return lines.join("\n").slice(-24_000);
}

export function normalizeQuestionPrompts(prompts: QuestionPromptInput[]): QuestionItem[] {
  if (prompts.length === 0) {
    throw new FactoryError({ code: "questions_required", message: "At least one question is required" });
  }
  return prompts.map((entry, index) => {
    const question = entry.question.trim();
    if (!question) throw new FactoryError({ code: "question_empty", message: `Question ${index + 1} is empty` });
    return {
      id: `q${index + 1}`,
      question,
      ...(entry.context?.trim() ? { context: entry.context.trim() } : {}),
      ...(entry.recommended_answer?.trim() ? { recommendedAnswer: entry.recommended_answer.trim() } : {}),
      ...(entry.options && entry.options.filter((option) => option.trim()).length > 0
        ? { options: entry.options.map((option) => option.trim()).filter(Boolean) }
        : {}),
    };
  });
}

export class QuestionService {
  readonly repository: InputRequestRepository;

  constructor(
    private readonly database: FactoryDatabase,
    private readonly workflow: WorkflowService,
  ) {
    this.repository = new InputRequestRepository(database);
  }

  createForRun(run: RunRecord, roleLabel: string, prompts: QuestionPromptInput[], context: string): InputRequestRecord {
    const existing = this.repository.findActiveForRun(run.id);
    if (existing) return existing;
    const questions = normalizeQuestionPrompts(prompts);
    return this.repository.create({
      id: `input-${randomUUID()}`,
      projectId: run.projectId,
      runId: run.id,
      workItemId: run.workItemId,
      role: roleLabel,
      stage: run.state === "waiting_input" ? run.resumeState ?? run.state : run.state,
      round: this.repository.countForRun(run.id) + 1,
      questions,
      context: context.trim(),
    });
  }

  createForIntake(projectId: string, workItemId: string, prompts: QuestionPromptInput[], context: string): InputRequestRecord {
    const existing = this.repository.findActiveForIntake(workItemId);
    if (existing) return existing;
    const questions = normalizeQuestionPrompts(prompts);
    return this.repository.create({
      id: `input-${randomUUID()}`,
      projectId,
      runId: null,
      workItemId,
      role: "intake",
      stage: "intake",
      round: this.repository.nextRoundForWorkItem(workItemId),
      questions,
      context: context.trim(),
    });
  }

  submitAnswers(input: { requestId: string; answers: QuestionAnswer[]; actorId?: string }): InputRequestRecord {
    const batch = this.repository.get(input.requestId);
    if (batch.status !== "open") {
      throw new FactoryError({
        code: "question_request_not_open",
        message: `Question batch ${batch.id} is ${batch.status}, not open`,
        details: { status: batch.status },
      });
    }
    if (batch.runId) {
      const run = this.workflow.getRun(batch.runId);
      if (run.state !== "waiting_input") {
        throw new FactoryError({ code: "question_request_not_open", message: `Run ${run.id} is ${run.state}, not waiting for input` });
      }
    }
    const byId = new Map<string, string>();
    for (const entry of input.answers) {
      if (byId.has(entry.questionId)) {
        throw new FactoryError({ code: "question_answer_duplicate", message: `Duplicate answer for ${entry.questionId}` });
      }
      byId.set(entry.questionId, entry.answer.trim());
    }
    const known = new Set(batch.questions.map((question) => question.id));
    for (const questionId of byId.keys()) {
      if (!known.has(questionId)) {
        throw new FactoryError({ code: "question_answer_unknown", message: `Unknown question id: ${questionId}` });
      }
    }
    const ordered: QuestionAnswer[] = batch.questions.map((question) => {
      const answer = byId.get(question.id)?.trim() ?? "";
      if (!answer) {
        throw new FactoryError({ code: "question_answer_missing", message: `An answer is required for ${question.id}` });
      }
      return { questionId: question.id, answer };
    });
    if (!this.repository.markSubmitted(batch.id, ordered, input.actorId?.trim() || "human")) {
      throw new FactoryError({ code: "question_request_not_open", message: `Question batch ${batch.id} was already answered` });
    }
    return this.repository.get(batch.id);
  }

  /** Transitions a run with submitted answers out of waiting_input atomically. */
  resumeSubmittedRun(runId: string): boolean {
    const batch = this.repository.findSubmittedForRun(runId);
    if (!batch) return false;
    const run = this.workflow.getRun(runId);
    if (run.state !== "waiting_input") return false;
    return this.database.transaction(() => {
      if (!this.repository.markResumed(batch.id)) return false;
      this.workflow.resolveInput(runId, { questionRequestId: batch.id, round: batch.round });
      return true;
    })();
  }

  historyText(workItemId: string, runId?: string): string {
    const batches = runId
      ? this.repository.listAnsweredHistory(workItemId, runId)
      : this.repository.listAnsweredForIntake(workItemId);
    return formatClarificationHistory(batches);
  }

  toPublic(batch: InputRequestRecord): Record<string, unknown> {
    return {
      id: batch.id,
      projectId: batch.projectId,
      runId: batch.runId,
      workItemId: batch.workItemId,
      role: batch.role,
      stage: batch.stage,
      round: batch.round,
      status: batch.status,
      questions: batch.questions,
      answers: batch.answers,
      context: batch.context,
      actorId: batch.actorId,
      createdAt: batch.createdAt,
      answeredAt: batch.answeredAt,
      resumedAt: batch.resumedAt,
    };
  }

  toInboxItem(view: OpenInputRequestView): Record<string, unknown> {
    return {
      ...this.toPublic(view),
      issueNumber: view.issueNumber,
      workItemTitle: view.workItemTitle,
      runState: view.runState,
    };
  }
}
