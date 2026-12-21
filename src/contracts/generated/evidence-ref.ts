/* Generated from JSON Schema. Do not edit directly. */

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
