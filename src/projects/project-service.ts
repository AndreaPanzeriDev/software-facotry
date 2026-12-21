import { FactoryError } from "../errors/factory-error.js";
import type { FactoryDatabase } from "../persistence/database.js";

export interface ProjectRegistration {
  id: string;
  name: string;
  repositoryOwner: string;
  repositoryName: string;
  repositoryRemote: string;
  githubProjectOwner: string;
  githubProjectNumber: number;
  config: unknown;
  configHash: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  repository: string;
  runs: number;
  activeRuns: number;
  updatedAt: string;
}

/** Registers projects and lists them. Each project keeps its own runs, attempts and configuration hash. */
export class ProjectService {
  constructor(private readonly database: FactoryDatabase) {}

  register(input: ProjectRegistration): void {
    const timestamp = new Date().toISOString();
    const existing = this.database.prepare("SELECT id FROM projects WHERE id = ?").get(input.id);
    if (existing) {
      this.database.prepare(`UPDATE projects SET
        name = ?, repository_owner = ?, repository_name = ?, repository_remote = ?,
        github_project_owner = ?, github_project_number = ?, config_json = ?, config_hash = ?, updated_at = ?
        WHERE id = ?`).run(
        input.name, input.repositoryOwner, input.repositoryName, input.repositoryRemote,
        input.githubProjectOwner, input.githubProjectNumber, JSON.stringify(input.config), input.configHash,
        timestamp, input.id,
      );
      return;
    }
    this.database.prepare(`INSERT INTO projects (
      id, name, repository_owner, repository_name, repository_remote,
      github_project_owner, github_project_number, config_json, config_hash, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.name, input.repositoryOwner, input.repositoryName, input.repositoryRemote,
      input.githubProjectOwner, input.githubProjectNumber, JSON.stringify(input.config), input.configHash,
      timestamp, timestamp,
    );
  }

  get(id: string): ProjectRegistration | null {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      repositoryOwner: String(row.repository_owner),
      repositoryName: String(row.repository_name),
      repositoryRemote: String(row.repository_remote),
      githubProjectOwner: String(row.github_project_owner),
      githubProjectNumber: Number(row.github_project_number),
      config: JSON.parse(String(row.config_json)) as unknown,
      configHash: String(row.config_hash),
    };
  }

  require(id: string): ProjectRegistration {
    const project = this.get(id);
    if (!project) throw new FactoryError({ code: "project_not_found", message: `Project not registered: ${id}` });
    return project;
  }

  list(): ProjectSummary[] {
    const rows = this.database.prepare(`
      SELECT p.id, p.name, p.repository_owner, p.repository_name, p.updated_at,
             COUNT(r.id) AS runs,
             SUM(CASE WHEN r.completed_at IS NULL THEN 1 ELSE 0 END) AS active_runs
      FROM projects p LEFT JOIN runs r ON r.project_id = p.id
      GROUP BY p.id ORDER BY p.id
    `).all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      repository: `${String(row.repository_owner)}/${String(row.repository_name)}`,
      runs: Number(row.runs ?? 0),
      activeRuns: Number(row.active_runs ?? 0),
      updatedAt: String(row.updated_at),
    }));
  }
}
