/* Generated from JSON Schema. Do not edit directly. */

export interface TaskEnvelope {
  schema_version: 1;
  task_id: string;
  run_id: string;
  attempt_id: string;
  role:
    | 'intake'
    | 'collect'
    | 'plan'
    | 'build'
    | 'qa'
    | 'security_review'
    | 'review'
    | 'docs_research'
    | 'docs_user'
    | 'docs_technical'
    | 'docs_review'
    | 'ui'
    | 'ui_refine'
    | 'visual'
    | 'improve';
  project: {
    id: string;
    name: string;
    repository: {
      owner: string;
      name: string;
      remote: string;
    };
  };
  work_item: {
    id: string;
    github_issue_number: number | null;
    title: string;
    body: string;
    acceptance_criteria: string[];
  };
  base_sha: string;
  workspace_path: string;
  allowed_tools: ('read' | 'write' | 'shell' | 'browser' | 'web_search' | 'web_fetch' | 'git_local' | 'github_read')[];
  context_policy: {
    allow_source: boolean;
    allow_diff: boolean;
    allow_builder_summary: boolean;
    allow_external_docs: boolean;
    allowed_paths: string[];
  };
  constraints: {
    max_changed_files?: number;
    max_changed_lines?: number;
    forbidden_paths?: string[];
    instructions?: string[];
  };
  inputs: {
    [k: string]: unknown;
  };
  prompt?: string;
  budget: {
    max_tokens?: number;
    max_cost?: number;
    max_seconds?: number;
  };
}
