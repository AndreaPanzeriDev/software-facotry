export const initialMigration = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repository_owner TEXT NOT NULL,
  repository_name TEXT NOT NULL,
  repository_remote TEXT NOT NULL,
  github_project_owner TEXT NOT NULL,
  github_project_number INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  github_issue_number INTEGER,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, github_issue_number)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK(state IN (
    'preflight', 'building', 'qa', 'review', 'preview', 'documentation',
    'local_approval', 'test_integration', 'test_verification', 'master_pr',
    'awaiting_master_merge', 'done', 'waiting_input', 'blocked', 'paused',
    'cancelled', 'failed'
  )),
  resume_state TEXT,
  base_branch TEXT NOT NULL,
  test_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT,
  active_attempt_id TEXT,
  skill_bundle_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX one_active_run_per_work_item
  ON runs(work_item_id) WHERE completed_at IS NULL;
CREATE INDEX runs_by_project_state ON runs(project_id, state);

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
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
  UNIQUE(run_id, role, ordinal)
);
CREATE INDEX attempts_by_run ON attempts(run_id, id);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('local', 'test', 'master')),
  head_sha TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('user', 'github')),
  decision TEXT NOT NULL CHECK(decision IN ('approved', 'rejected', 'cancelled')),
  feedback TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX approvals_by_run ON approvals(run_id, kind, created_at);

CREATE TABLE evidence (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES attempts(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  uri TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  media_type TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK(privacy IN ('local', 'review_required', 'publishable')),
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX evidence_by_run ON evidence(run_id, head_sha);

CREATE TABLE findings (
  id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  review_round INTEGER NOT NULL,
  owner TEXT NOT NULL,
  class TEXT NOT NULL,
  severity TEXT NOT NULL,
  location TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  introduced_head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'fixed', 'not_fixed', 'no_longer_applies')),
  resolution_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(run_id, id)
);

CREATE TABLE remote_operations (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
  operation_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('planned', 'in_flight', 'confirmed', 'unknown', 'failed')),
  remote_reference TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);
CREATE INDEX remote_operations_by_run ON remote_operations(run_id, operation_type);

CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX run_events_by_run ON run_events(run_id, id);
`;
