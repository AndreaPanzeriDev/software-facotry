/* Generated from JSON Schema. Do not edit directly. */

export interface UiResult {
  /**
   * @minItems 1
   */
  files: [
    {
      path: string;
      action: 'created' | 'updated' | 'unchanged';
      summary: string;
    },
    ...{
      path: string;
      action: 'created' | 'updated' | 'unchanged';
      summary: string;
    }[]
  ];
  endpoints_used: string[];
  actions_exposed: string[];
  theme: string;
  unverified: string[];
}
