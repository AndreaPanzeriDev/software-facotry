export const testHeadSha = "a".repeat(40);
export const testBaseSha = "c".repeat(40);
export const testContentHash = "b".repeat(64);

export const validEvidence = {
  id: "evidence-1",
  type: "test_log",
  uri: "file:///tmp/evidence.log",
  sha256: testContentHash,
  head_sha: testHeadSha,
  media_type: "text/plain",
  privacy: "local",
  metadata: {},
};

export const validFinding = {
  id: "R1",
  run_id: "run-1",
  review_round: 1,
  owner: "build",
  class: "Bug",
  severity: "blocker",
  location: "src/example.ts:1",
  description: "Example finding",
  evidence: [validEvidence],
  introduced_head_sha: testHeadSha,
  status: "open",
  resolution: null,
};

export const validAttemptResult = {
  schema_version: 1,
  attempt_id: "attempt-1",
  status: "completed",
  head_sha: testHeadSha,
  summary: "Completed",
  artifacts: [validEvidence],
  checks: [],
  findings: [validFinding],
  uncertainties: [],
  remaining_work: [],
};

export const validTaskEnvelope = {
  schema_version: 1,
  task_id: "task-1",
  run_id: "run-1",
  attempt_id: "attempt-1",
  role: "build",
  project: {
    id: "portal",
    name: "Customer Portal",
    repository: {
      owner: "example-org",
      name: "customer-portal",
      remote: "https://github.com/example-org/customer-portal",
    },
  },
  work_item: {
    id: "work-1",
    github_issue_number: 1,
    title: "Example",
    body: "Example issue",
    acceptance_criteria: ["It works"],
  },
  base_sha: testBaseSha,
  workspace_path: "/tmp/worktree",
  allowed_tools: ["read", "write", "shell"],
  context_policy: {
    allow_source: true,
    allow_diff: true,
    allow_builder_summary: false,
    allow_external_docs: true,
    allowed_paths: ["src"],
  },
  constraints: {},
  inputs: {},
  budget: { max_seconds: 60 },
};
