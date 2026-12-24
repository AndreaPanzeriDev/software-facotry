export const questionsMigration = `
ALTER TABLE runs ADD COLUMN analysis_completed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN analysis_brief TEXT;

CREATE TABLE input_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
  work_item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  stage TEXT NOT NULL,
  round INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'submitted', 'resumed', 'cancelled')),
  questions_json TEXT NOT NULL,
  answers_json TEXT,
  context TEXT NOT NULL DEFAULT '',
  actor_id TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT,
  resumed_at TEXT
);

CREATE UNIQUE INDEX one_active_input_request_per_run
  ON input_requests(run_id)
  WHERE run_id IS NOT NULL AND status IN ('open', 'submitted');

CREATE UNIQUE INDEX one_active_input_request_per_work_item
  ON input_requests(work_item_id)
  WHERE run_id IS NULL AND work_item_id IS NOT NULL AND status IN ('open', 'submitted');

CREATE INDEX input_requests_by_project_status
  ON input_requests(project_id, status, created_at);

CREATE INDEX input_requests_by_run
  ON input_requests(run_id, round);
`;
