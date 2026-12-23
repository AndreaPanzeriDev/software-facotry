/* Generated from JSON Schema. Do not edit directly. */

export interface UserDocResult {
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
  screenshots: {
    feature_id: string;
    path: string;
    description: string;
  }[];
  /**
   * @minItems 1
   */
  observed: [
    {
      feature_id: string;
      description: string;
      verified: boolean;
    },
    ...{
      feature_id: string;
      description: string;
      verified: boolean;
    }[]
  ];
  unverified?: string[];
  proposed_features?: {
    id: string;
    title: string;
    reason: string;
  }[];
}
