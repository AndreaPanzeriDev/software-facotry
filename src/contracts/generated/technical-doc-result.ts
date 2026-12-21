/* Generated from JSON Schema. Do not edit directly. */

export interface TechnicalDocResult {
  /**
   * @minItems 1
   */
  documents: [
    {
      feature_id: string;
      path: string;
      action: 'created' | 'updated' | 'unchanged';
      summary: string;
    },
    ...{
      feature_id: string;
      path: string;
      action: 'created' | 'updated' | 'unchanged';
      summary: string;
    }[]
  ];
  /**
   * @minItems 1
   */
  mappings: [
    {
      feature_id: string;
      components: string[];
      apis: string[];
      data: string[];
      tests: string[];
      /**
       * @minItems 1
       */
      sources: [string, ...string[]];
    },
    ...{
      feature_id: string;
      components: string[];
      apis: string[];
      data: string[];
      tests: string[];
      /**
       * @minItems 1
       */
      sources: [string, ...string[]];
    }[]
  ];
  discrepancies?: string[];
  unverified?: string[];
}
