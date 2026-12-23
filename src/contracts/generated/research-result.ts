/* Generated from JSON Schema. Do not edit directly. */

export type ResearchResult = {
  status: 'resolved' | 'needs_user' | 'unavailable';
  intent: string;
  environment?: {
    technology?: string;
    version?: string;
    framework?: string;
    environment?: 'local' | 'test' | 'production';
  };
  sources: {
    url: string;
    type: 'official_docs' | 'changelog' | 'local_docs' | 'user_provided';
    version?: string;
    /**
     * @minItems 1
     */
    supports: [string, ...string[]];
  }[];
  guidance: {
    instruction: string;
    /**
     * @minItems 1
     */
    source_urls: [string, ...string[]];
    caveats?: string[];
  }[];
  unresolved: string[];
  questions?: string[];
};
