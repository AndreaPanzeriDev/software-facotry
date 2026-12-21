/* Generated from JSON Schema. Do not edit directly. */

export interface PreflightResult {
  status: 'passed' | 'failed';
  /**
   * @minItems 1
   */
  checks: [
    {
      id: string;
      status: 'passed' | 'failed' | 'skipped';
      detail?: string;
    },
    ...{
      id: string;
      status: 'passed' | 'failed' | 'skipped';
      detail?: string;
    }[]
  ];
}
