/* Generated from JSON Schema. Do not edit directly. */

export interface AnalysisResult {
  brief: string;
  decisions: string[];
  research: {
    question: string;
    /**
     * @minItems 1
     */
    sources: [string, ...string[]];
    conclusion: string;
  }[];
}
