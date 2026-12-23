/* Generated from JSON Schema. Do not edit directly. */

export interface BuildResult {
  implementation_summary: string;
  /**
   * @minItems 1
   */
  acceptance_claims: [
    {
      criterion: string;
      implementation: string;
      evidence: string[];
    },
    ...{
      criterion: string;
      implementation: string;
      evidence: string[];
    }[]
  ];
  decisions: {
    question: string;
    choice: string;
    rationale: string;
    alternatives: string[];
  }[];
  research?: {
    question: string;
    /**
     * @minItems 1
     */
    sources: [string, ...string[]];
    conclusion: string;
  }[];
}
