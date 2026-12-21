/* Generated from JSON Schema. Do not edit directly. */

export interface SecurityResult {
  scope: {
    base_sha: string;
    head_sha: string;
    /**
     * @minItems 1
     */
    files_reviewed: [string, ...string[]];
  };
  findings: {
    category: string;
    severity: 'high' | 'medium' | 'low';
    confidence: number;
    location: string;
    description: string;
    exploit_scenario: string;
    recommendation: string;
  }[];
  notes?: string[];
}
