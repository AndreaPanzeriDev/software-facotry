import { FactoryError } from "../errors/factory-error.js";
import type { FactoryDatabase } from "./database.js";

export interface QuestionItem {
  id: string;
  question: string;
  context?: string;
  recommendedAnswer?: string;
  options?: string[];
}

export interface QuestionAnswer {
  questionId: string;
  answer: string;
}

export type InputRequestStatus = "open" | "submitted" | "resumed" | "cancelled";

export interface InputRequestRecord {
  id: string;
  projectId: string;
  runId: string | null;
  workItemId: string | null;
  role: string;
  stage: string;
  round: number;
  status: InputRequestStatus;
  questions: QuestionItem[];
  answers: QuestionAnswer[] | null;
  context: string;
  actorId: string | null;
  createdAt: string;
  answeredAt: string | null;
  resumedAt: string | null;
}

export interface OpenInputRequestView extends InputRequestRecord {
  issueNumber: number | null;
  workItemTitle: string;
  runState: string | null;
}

function mapRecord(row: Record<string, unknown>): InputRequestRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    runId: row.run_id ? String(row.run_id) : null,
    workItemId: row.work_item_id ? String(row.work_item_id) : null,
    role: String(row.role),
    stage: String(row.stage),
    round: Number(row.round),
    status: String(row.status) as InputRequestStatus,
    questions: JSON.parse(String(row.questions_json)) as QuestionItem[],
    answers: row.answers_json ? (JSON.parse(String(row.answers_json)) as QuestionAnswer[]) : null,
    context: String(row.context ?? ""),
    actorId: row.actor_id ? String(row.actor_id) : null,
    createdAt: String(row.created_at),
    answeredAt: row.answered_at ? String(row.answered_at) : null,
    resumedAt: row.resumed_at ? String(row.resumed_at) : null,
  };
}

export class InputRequestRepository {
  constructor(readonly database: FactoryDatabase) {}

  create(input: {
    id: string;
    projectId: string;
    runId?: string | null;
    workItemId?: string | null;
    role: string;
    stage: string;
    round: number;
    questions: QuestionItem[];
    context: string;
  }): InputRequestRecord {
    this.database.prepare(`INSERT INTO input_requests (
      id, project_id, run_id, work_item_id, role, stage, round, status,
      questions_json, context, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`).run(
      input.id,
      input.projectId,
      input.runId ?? null,
      input.workItemId ?? null,
      input.role,
      input.stage,
      input.round,
      JSON.stringify(input.questions),
      input.context,
      new Date().toISOString(),
    );
    return this.get(input.id);
  }

  get(id: string): InputRequestRecord {
    const row = this.database.prepare("SELECT * FROM input_requests WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new FactoryError({ code: "question_request_not_found", message: `Question batch not found: ${id}` });
    return mapRecord(row);
  }

  findActiveForRun(runId: string): InputRequestRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM input_requests WHERE run_id = ? AND status IN ('open', 'submitted') ORDER BY created_at DESC LIMIT 1",
    ).get(runId) as Record<string, unknown> | undefined;
    return row ? mapRecord(row) : null;
  }

  findActiveForIntake(workItemId: string): InputRequestRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM input_requests WHERE run_id IS NULL AND work_item_id = ? AND status IN ('open', 'submitted') ORDER BY created_at DESC LIMIT 1",
    ).get(workItemId) as Record<string, unknown> | undefined;
    return row ? mapRecord(row) : null;
  }

  findOpenForRun(runId: string): InputRequestRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM input_requests WHERE run_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1",
    ).get(runId) as Record<string, unknown> | undefined;
    return row ? mapRecord(row) : null;
  }

  findSubmittedForRun(runId: string): InputRequestRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM input_requests WHERE run_id = ? AND status = 'submitted' ORDER BY created_at DESC LIMIT 1",
    ).get(runId) as Record<string, unknown> | undefined;
    return row ? mapRecord(row) : null;
  }

  countForRun(runId: string): number {
    const row = this.database.prepare("SELECT COUNT(*) AS count FROM input_requests WHERE run_id = ?").get(runId) as { count: number };
    return Number(row.count);
  }

  nextRoundForWorkItem(workItemId: string): number {
    const row = this.database.prepare(
      "SELECT COALESCE(MAX(round), 0) + 1 AS next FROM input_requests WHERE work_item_id = ?",
    ).get(workItemId) as { next: number };
    return Number(row.next);
  }

  listForRun(runId: string): InputRequestRecord[] {
    return (this.database.prepare("SELECT * FROM input_requests WHERE run_id = ? ORDER BY created_at, id").all(runId) as Array<Record<string, unknown>>).map(mapRecord);
  }

  /** Answered rounds for a run plus answered pre-run intake rounds of its work item. */
  listAnsweredHistory(workItemId: string, runId: string): InputRequestRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM input_requests
      WHERE status IN ('submitted', 'resumed')
        AND (run_id = ? OR (run_id IS NULL AND work_item_id = ?))
      ORDER BY created_at, id
    `).all(runId, workItemId) as Array<Record<string, unknown>>;
    return rows.map(mapRecord);
  }

  listAnsweredForIntake(workItemId: string): InputRequestRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM input_requests
      WHERE work_item_id = ? AND run_id IS NULL AND status IN ('submitted', 'resumed')
      ORDER BY created_at, id
    `).all(workItemId) as Array<Record<string, unknown>>;
    return rows.map(mapRecord);
  }

  listOpenInbox(projectId?: string | null): OpenInputRequestView[] {
    const rows = (projectId
      ? this.database.prepare(`
          SELECT ir.*, w.title AS work_item_title, w.github_issue_number AS issue_number, r.state AS run_state
          FROM input_requests ir
          LEFT JOIN work_items w ON w.id = ir.work_item_id
          LEFT JOIN runs r ON r.id = ir.run_id
          WHERE ir.project_id = ? AND ir.status = 'open'
            AND (ir.run_id IS NULL OR (r.completed_at IS NULL AND r.state = 'waiting_input'))
          ORDER BY ir.created_at, ir.id
        `).all(projectId)
      : this.database.prepare(`
          SELECT ir.*, w.title AS work_item_title, w.github_issue_number AS issue_number, r.state AS run_state
          FROM input_requests ir
          LEFT JOIN work_items w ON w.id = ir.work_item_id
          LEFT JOIN runs r ON r.id = ir.run_id
          WHERE ir.status = 'open'
            AND (ir.run_id IS NULL OR (r.completed_at IS NULL AND r.state = 'waiting_input'))
          ORDER BY ir.created_at, ir.id
        `).all()) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      ...mapRecord(row),
      issueNumber: row.issue_number === null || row.issue_number === undefined ? null : Number(row.issue_number),
      workItemTitle: row.work_item_title ? String(row.work_item_title) : "",
      runState: row.run_state ? String(row.run_state) : null,
    }));
  }

  listSubmittedRuns(projectId: string): InputRequestRecord[] {
    const rows = this.database.prepare(`
      SELECT ir.*
      FROM input_requests ir
      JOIN runs r ON r.id = ir.run_id
      WHERE ir.project_id = ? AND ir.status = 'submitted'
        AND r.state = 'waiting_input' AND r.completed_at IS NULL
      ORDER BY ir.answered_at, ir.id
    `).all(projectId) as Array<Record<string, unknown>>;
    return rows.map(mapRecord);
  }

  markSubmitted(id: string, answers: QuestionAnswer[], actorId: string): boolean {
    const result = this.database.prepare(`UPDATE input_requests
      SET status = 'submitted', answers_json = ?, actor_id = ?, answered_at = ?
      WHERE id = ? AND status = 'open'`).run(JSON.stringify(answers), actorId, new Date().toISOString(), id);
    return result.changes === 1;
  }

  markSubmittedIntakeResumed(workItemId: string): void {
    this.database.prepare(`UPDATE input_requests SET status = 'resumed', resumed_at = ?
      WHERE work_item_id = ? AND run_id IS NULL AND status = 'submitted'`).run(new Date().toISOString(), workItemId);
  }

  markResumed(id: string): boolean {
    const result = this.database.prepare(`UPDATE input_requests
      SET status = 'resumed', resumed_at = ?
      WHERE id = ? AND status = 'submitted'`).run(new Date().toISOString(), id);
    return result.changes === 1;
  }
}
