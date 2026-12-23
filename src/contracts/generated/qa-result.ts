/* Generated from JSON Schema. Do not edit directly. */

export interface QaResult {
  plan?: string;
  /**
   * @minItems 1
   */
  acceptance_results: [
    {
      criterion: string;
      status: 'passed' | 'failed' | 'unverified';
      tests: string[];
      evidence: string[];
      detail?: string;
    },
    ...{
      criterion: string;
      status: 'passed' | 'failed' | 'unverified';
      tests: string[];
      evidence: string[];
      detail?: string;
    }[]
  ];
  test_gaps: {
    description: string;
    severity: 'high' | 'medium' | 'low';
    witness?: string;
    needs_product_change: boolean;
  }[];
  uncertainties?: string[];
}
