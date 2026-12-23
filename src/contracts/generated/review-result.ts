/* Generated from JSON Schema. Do not edit directly. */

export interface ReviewResult {
  /**
   * @minItems 1
   */
  hypotheses: [
    {
      statement: string;
      verdict: 'confirmed' | 'refuted' | 'unverified';
      evidence: string[];
    },
    ...{
      statement: string;
      verdict: 'confirmed' | 'refuted' | 'unverified';
      evidence: string[];
    }[]
  ];
  prior_findings: {
    id: string;
    status: 'fixed' | 'not_fixed' | 'no_longer_applies';
    /**
     * @minItems 1
     */
    evidence: [string, ...string[]];
  }[];
  findings: {
    class: 'Gap' | 'Bug' | 'Verification miss' | 'Scope drift' | 'Over-engineering';
    severity: 'blocker' | 'should_fix' | 'nit';
    owner: 'build' | 'qa' | 'review' | 'docs_user' | 'docs_technical' | 'human';
    location: string;
    description: string;
    evidence: string[];
  }[];
  verification: {
    command: string;
    result: 'passed' | 'failed';
    evidence: string;
  }[];
  conclusion: 'approved' | 'changes_requested' | 'unverified';
}
