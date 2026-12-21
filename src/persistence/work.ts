import { FactoryError } from "../errors/factory-error.js";
import type { FactoryDatabase } from "./database.js";
import { RemoteOperationRepository } from "./remote-operations.js";

export type WorkItemKind = "feature" | "bug" | "refactor" | "tests" | "docs" | "tech-debt";
export type Complexity = "low" | "medium" | "high";

export interface WorkItemRecord {
  id: string;
  projectId: string;
  githubIssueNumber: number | null;
  title: string;
  body: string;
  acceptanceCriteria: string[];
  kind: WorkItemKind | null;
  complexity: Complexity | null;
  blockedBy: string[];
  readyAuthorizedAt: string | null;
  planId: string | null;
  documentationImpact: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DraftWorkItemInput {
  id: string;
  projectId: string;
  title: string;
  body: string;
  acceptanceCriteria: string[];
  planId?: string;
  blockedBy?: string[];
  kind?: WorkItemKind;
  complexity?: Complexity;
  documentationImpact?: string;
}

export interface PlanRecord {
  id: string;
  projectId: string;
  sourceWorkItemId: string | null;
  status: "draft" | "approved" | "published" | "cancelled";
  spec: unknown;
  tickets: unknown[];
  createdAt: string;
  updatedAt: string;
}

function now(): string {
  return new Date().toISOString();
}

function parseArray(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const parsed = JSON.parse(value) as unknown;
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

function mapWorkItem(row: Record<string, unknown>): WorkItemRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    githubIssueNumber: row.github_issue_number === null || row.github_issue_number === undefined ? null : Number(row.github_issue_number),
    title: String(row.title),
    body: String(row.body),
    acceptanceCriteria: parseArray(row.acceptance_criteria_json),
    kind: row.kind ? (String(row.kind) as WorkItemKind) : null,
    complexity: row.complexity ? (String(row.complexity) as Complexity) : null,
    blockedBy: parseArray(row.blocked_by_json),
    readyAuthorizedAt: row.ready_authorized_at ? String(row.ready_authorized_at) : null,
    planId: row.plan_id ? String(row.plan_id) : null,
    documentationImpact: row.documentation_impact ? String(row.documentation_impact) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export class WorkRepository extends RemoteOperationRepository {
  constructor(database: FactoryDatabase) {
    super(database);
  }

  createDraftWorkItem(input: DraftWorkItemInput): WorkItemRecord {
    const timestamp = now();
    this.database.prepare(`INSERT INTO work_items (
      id, project_id, github_issue_number, title, body, acceptance_criteria_json,
      kind, complexity, blocked_by_json, plan_id, documentation_impact, created_at, updated_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.projectId, input.title, input.body,
      JSON.stringify(input.acceptanceCriteria),
      input.kind ?? null, input.complexity ?? null,
      JSON.stringify(input.blockedBy ?? []), input.planId ?? null,
      input.documentationImpact ?? null, timestamp, timestamp,
    );
    return this.getWorkItem(input.id);
  }

  getWorkItem(id: string): WorkItemRecord {
    const row = this.database.prepare("SELECT * FROM work_items WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new FactoryError({ code: "work_item_not_found", message: `Work item not found: ${id}` });
    return mapWorkItem(row);
  }

  updateDraft(input: {
    id: string;
    title: string;
    body: string;
    acceptanceCriteria: string[];
    kind?: WorkItemKind;
    complexity?: Complexity;
    documentationImpact?: string;
  }): WorkItemRecord {
    this.database.prepare(`UPDATE work_items SET
      title = ?, body = ?, acceptance_criteria_json = ?, kind = COALESCE(?, kind),
      complexity = COALESCE(?, complexity), documentation_impact = COALESCE(?, documentation_impact),
      updated_at = ? WHERE id = ?`).run(
      input.title, input.body, JSON.stringify(input.acceptanceCriteria),
      input.kind ?? null, input.complexity ?? null, input.documentationImpact ?? null,
      now(), input.id,
    );
    return this.getWorkItem(input.id);
  }

  attachIssue(input: { id: string; issueNumber: number }): WorkItemRecord {
    this.database.prepare("UPDATE work_items SET github_issue_number = ?, updated_at = ? WHERE id = ?")
      .run(input.issueNumber, now(), input.id);
    return this.getWorkItem(input.id);
  }

  setBlockedBy(id: string, blockedBy: string[]): void {
    this.database.prepare("UPDATE work_items SET blocked_by_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(blockedBy), now(), id);
  }

  authorizeReady(id: string): WorkItemRecord {
    this.database.prepare("UPDATE work_items SET ready_authorized_at = ?, updated_at = ? WHERE id = ?")
      .run(now(), now(), id);
    return this.getWorkItem(id);
  }

  createPlan(input: { id: string; projectId: string; sourceWorkItemId?: string; spec: unknown; tickets: unknown[] }): PlanRecord {
    const timestamp = now();
    this.database.prepare(`INSERT INTO plans (
      id, project_id, source_work_item_id, status, spec_json, tickets_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`).run(
      input.id, input.projectId, input.sourceWorkItemId ?? null,
      JSON.stringify(input.spec), JSON.stringify(input.tickets), timestamp, timestamp,
    );
    return this.getPlan(input.id);
  }

  getPlan(id: string): PlanRecord {
    const row = this.database.prepare("SELECT * FROM plans WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new FactoryError({ code: "plan_not_found", message: `Plan not found: ${id}` });
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      sourceWorkItemId: row.source_work_item_id ? String(row.source_work_item_id) : null,
      status: String(row.status) as PlanRecord["status"],
      spec: JSON.parse(String(row.spec_json)) as unknown,
      tickets: JSON.parse(String(row.tickets_json)) as unknown[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  setPlanStatus(id: string, status: PlanRecord["status"]): PlanRecord {
    this.database.prepare("UPDATE plans SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
    return this.getPlan(id);
  }

  createResearchRecord(input: { id: string; projectId: string; workItemId?: string; question: unknown; result: unknown }): void {
    this.database.prepare(`INSERT INTO research_records (id, project_id, work_item_id, question_json, result_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      input.id, input.projectId, input.workItemId ?? null,
      JSON.stringify(input.question), JSON.stringify(input.result), now(),
    );
  }
}
