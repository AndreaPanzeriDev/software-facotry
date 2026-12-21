/* Generated from JSON Schema. Do not edit directly. */

export interface PlanResult {
  spec: Spec;
  /**
   * @minItems 1
   */
  tickets: [Ticket, ...Ticket[]];
}
export interface Spec {
  problem: string;
  solution: string;
  out_of_scope: string[];
  testing_decisions: string[];
  documentation_impact?: 'user' | 'technical' | 'both' | 'none';
}
export interface Ticket {
  id: string;
  title: string;
  what_to_build: string;
  /**
   * @minItems 1
   */
  acceptance_criteria: [string, ...string[]];
  blocked_by: string[];
  preview_requirements?: string[];
  complexity?: 'low' | 'medium' | 'high';
}
