/* Generated from JSON Schema. Do not edit directly. */

export type IntakeResult = {
  outcome: 'ready_for_approval' | 'needs_input' | 'no_issue_needed';
  title: string;
  body: string;
  acceptance_criteria: string[];
  open_questions: string[];
  kind?: 'feature' | 'bug' | 'refactor' | 'tests' | 'docs' | 'tech-debt';
  complexity?: 'low' | 'medium' | 'high';
  preview_requirements?: string[];
  documentation_impact?: 'user' | 'technical' | 'both' | 'none';
  rationale?: string;
};
