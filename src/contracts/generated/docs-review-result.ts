/* Generated from JSON Schema. Do not edit directly. */

export interface DocsReviewResult {
  documents_reviewed?: string[];
  findings: {
    path: string;
    class: 'Gap' | 'Bug' | 'Verification miss' | 'Scope drift' | 'Over-engineering';
    severity: 'blocker' | 'should_fix' | 'nit';
    description: string;
    evidence: string[];
  }[];
  verdict: 'approved' | 'changes_requested' | 'unverified';
}
