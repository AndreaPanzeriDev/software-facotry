/* Generated from JSON Schema. Do not edit directly. */

export type AttemptResult = {
  schema_version: 1;
  attempt_id: string;
  status: 'completed' | 'partial' | 'changes_requested' | 'needs_input' | 'blocked' | 'failed';
  head_sha: string;
  summary: string;
  artifacts: EvidenceRef[];
  checks: CheckResult[];
  findings: Finding[];
  uncertainties: string[];
  remaining_work: string[];
  questions?: {
    question: string;
    context?: string;
    recommended_answer?: string;
    options?: string[];
  }[];
  result?: {
    [k: string]: unknown;
  };
  failure_reason?: FailureReason;
};

export interface EvidenceRef {
  id: string;
  type: 'test_log' | 'screenshot' | 'document' | 'diagram' | 'report' | 'source' | 'other';
  uri: string;
  sha256: string;
  head_sha: string;
  media_type: string;
  privacy: 'local' | 'review_required' | 'publishable';
  metadata: {
    [k: string]: unknown;
  };
}
export interface CheckResult {
  id: string;
  command: string;
  result: 'passed' | 'failed' | 'skipped';
  evidence: EvidenceRef[];
}
export interface Finding {
  id: string;
  run_id: string;
  review_round: number;
  owner: 'build' | 'qa' | 'review' | 'docs_user' | 'docs_technical' | 'human';
  class: 'Gap' | 'Bug' | 'Verification miss' | 'Scope drift' | 'Over-engineering';
  severity: 'blocker' | 'should_fix' | 'nit';
  location: string;
  description: string;
  evidence: EvidenceRef[];
  introduced_head_sha: string;
  status: 'open' | 'fixed' | 'not_fixed' | 'no_longer_applies';
  resolution: {
    detail: string;
    head_sha: string;
    completed_at: string;
  } | null;
}
export interface FailureReason {
  code: string;
  message: string;
  retryable: boolean;
  outcome: 'known' | 'unknown';
  details?: {
    [k: string]: unknown;
  };
}
