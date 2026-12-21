import type { FactoryDatabase } from "../persistence/database.js";

export interface RoleAttemptStats {
  scope: "run" | "project";
  role: string;
  total: number;
  succeeded: number;
  failed: number;
  averageSeconds: number | null;
}

export interface ProjectStats {
  projectId: string | null;
  runs: { total: number; byState: Record<string, number> };
  attempts: RoleAttemptStats[];
  findings: { total: number; open: number; byClass: Record<string, number>; bySeverity: Record<string, number> };
  approvals: Record<string, number>;
  evidence: Record<string, number>;
  usage: { inputTokens: number; outputTokens: number; cost: number };
}

function countBy(rows: Array<Record<string, unknown>>, key: string): Record<string, number> {
  const output: Record<string, number> = {};
  for (const row of rows) {
    const name = String(row[key] ?? "unknown");
    output[name] = Number(row.count ?? 0);
  }
  return output;
}

/** Read-only statistics derived from the factory database. */
export class StatsService {
  constructor(private readonly database: FactoryDatabase) {}

  forProject(projectId: string | null = null): ProjectStats {
    const filter = projectId ? " WHERE project_id = ?" : "";
    const runs = this.database.prepare(`SELECT state, COUNT(*) AS count FROM runs${filter} GROUP BY state`).all(...(projectId ? [projectId] : [])) as Array<Record<string, unknown>>;
    const attempts = this.database.prepare(`
      SELECT 'run' AS scope, a.role AS role, a.status AS status, COUNT(*) AS count,
             AVG((julianday(a.ended_at) - julianday(a.started_at)) * 86400) AS avg_seconds
      FROM attempts a JOIN runs r ON r.id = a.run_id${projectId ? " WHERE r.project_id = ?" : ""}
      GROUP BY a.role, a.status
      UNION ALL
      SELECT 'project' AS scope, p.role AS role, p.status AS status, COUNT(*) AS count,
             AVG((julianday(p.ended_at) - julianday(p.started_at)) * 86400) AS avg_seconds
      FROM project_attempts p${projectId ? " WHERE p.project_id = ?" : ""}
      GROUP BY p.role, p.status
    `).all(...(projectId ? [projectId, projectId] : [])) as Array<Record<string, unknown>>;

    const perRole = new Map<string, RoleAttemptStats>();
    for (const row of attempts) {
      const key = `${row.scope}:${row.role}`;
      const entry = perRole.get(key) ?? {
        scope: row.scope as "run" | "project",
        role: String(row.role),
        total: 0,
        succeeded: 0,
        failed: 0,
        averageSeconds: null,
      };
      const count = Number(row.count ?? 0);
      entry.total += count;
      if (row.status === "succeeded") entry.succeeded += count;
      if (row.status === "failed" || row.status === "timed_out") entry.failed += count;
      const seconds = row.avg_seconds === null || row.avg_seconds === undefined ? null : Number(row.avg_seconds);
      if (seconds !== null && Number.isFinite(seconds)) {
        entry.averageSeconds = entry.averageSeconds === null ? seconds : (entry.averageSeconds + seconds) / 2;
      }
      perRole.set(key, entry);
    }

    const findings = this.database.prepare(`
      SELECT f.class AS class, f.severity AS severity, f.status AS status, COUNT(*) AS count
      FROM findings f JOIN runs r ON r.id = f.run_id${projectId ? " WHERE r.project_id = ?" : ""}
      GROUP BY f.class, f.severity, f.status
    `).all(...(projectId ? [projectId] : [])) as Array<Record<string, unknown>>;
    const approvals = this.database.prepare(`
      SELECT ap.kind AS kind, COUNT(*) AS count
      FROM approvals ap JOIN runs r ON r.id = ap.run_id${projectId ? " WHERE r.project_id = ?" : ""}
      GROUP BY ap.kind
    `).all(...(projectId ? [projectId] : [])) as Array<Record<string, unknown>>;
    const evidence = this.database.prepare(`
      SELECT e.type AS type, COUNT(*) AS count
      FROM evidence e JOIN runs r ON r.id = e.run_id${projectId ? " WHERE r.project_id = ?" : ""}
      GROUP BY e.type
    `).all(...(projectId ? [projectId] : [])) as Array<Record<string, unknown>>;
    const usageRows = this.database.prepare(`
      SELECT re.payload_json AS payload
      FROM run_events re JOIN runs r ON r.id = re.run_id
      WHERE re.event_type = 'AGENT_USAGE'${projectId ? " AND r.project_id = ?" : ""}
    `).all(...(projectId ? [projectId] : [])) as Array<{ payload: string }>;

    const usage = { inputTokens: 0, outputTokens: 0, cost: 0 };
    for (const row of usageRows) {
      try {
        const payload = JSON.parse(row.payload) as { inputTokens?: number; outputTokens?: number; cost?: number };
        usage.inputTokens += payload.inputTokens ?? 0;
        usage.outputTokens += payload.outputTokens ?? 0;
        usage.cost += payload.cost ?? 0;
      } catch {
        // an unreadable usage event is skipped rather than failing the report
      }
    }

    const byState = countBy(runs, "state");
    return {
      projectId,
      runs: { total: Object.values(byState).reduce((sum, value) => sum + value, 0), byState },
      attempts: [...perRole.values()].sort((left, right) => `${left.scope}:${left.role}`.localeCompare(`${right.scope}:${right.role}`)),
      findings: {
        total: findings.reduce((sum, row) => sum + Number(row.count ?? 0), 0),
        open: findings.filter((row) => row.status === "open").reduce((sum, row) => sum + Number(row.count ?? 0), 0),
        byClass: countBy(findings, "class"),
        bySeverity: countBy(findings, "severity"),
      },
      approvals: countBy(approvals, "kind"),
      evidence: countBy(evidence, "type"),
      usage,
    };
  }
}
