/* Generated from JSON Schema. Do not edit directly. */

export interface Approval {
  id: string;
  run_id: string;
  kind: 'local' | 'test' | 'master';
  head_sha: string;
  actor: {
    id: string;
    type: 'user' | 'github';
  };
  decision: 'approved' | 'rejected' | 'cancelled';
  feedback?: string;
  created_at: string;
}
