export const planningMigration = `
CREATE TABLE project_attempts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  work_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  role TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  skill_versions_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out')),
  input_json TEXT NOT NULL,
  output_json TEXT,
  error_code TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, role, ordinal)
);
CREATE INDEX project_attempts_by_project ON project_attempts(project_id, role);

CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_work_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK(status IN ('draft', 'approved', 'published', 'cancelled')),
  spec_json TEXT NOT NULL,
  tickets_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE research_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  work_item_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  question_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

ALTER TABLE work_items ADD COLUMN kind TEXT;
ALTER TABLE work_items ADD COLUMN complexity TEXT;
ALTER TABLE work_items ADD COLUMN blocked_by_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE work_items ADD COLUMN ready_authorized_at TEXT;
ALTER TABLE work_items ADD COLUMN plan_id TEXT REFERENCES plans(id);
ALTER TABLE work_items ADD COLUMN documentation_impact TEXT;
`;
