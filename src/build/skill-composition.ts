import type { WorkItemKind } from "../persistence/work.js";
import { composeRolePrompt, type ComposedPrompt } from "../tasks/prompt.js";

/** Vendored skills selected by work-item kind, in the order they must be applied. */
export const BUILD_SKILLS: Record<WorkItemKind | "default", string[]> = {
  feature: ["mattpocock:implement", "mattpocock:tdd", "mattpocock:codebase-design"],
  bug: ["mattpocock:diagnosing-bugs", "mattpocock:tdd"],
  refactor: ["mattpocock:codebase-design", "mattpocock:tdd"],
  "tech-debt": ["mattpocock:codebase-design", "mattpocock:tdd"],
  tests: ["mattpocock:tdd"],
  docs: [],
  default: ["mattpocock:tdd"],
};

/** Vendored skills applied to every build, whatever the work-item kind. */
export const BUILD_ALWAYS_SKILLS = [
  "ponytail:ponytail",
  "superpowers:verification-before-completion",
  "mattpocock:code-review",
];

export function buildSkillsFor(kind: WorkItemKind | null): string[] {
  const selected = BUILD_SKILLS[kind ?? "default"] ?? BUILD_SKILLS.default;
  return [...selected, ...BUILD_ALWAYS_SKILLS];
}

/** Builds the single instruction handed to the build provider. */
export function composeBuildPrompt(input: {
  internal: { id: string; version: string; prompt: string };
  vendored: Array<{ id: string; version: string; prompt: string }>;
  constraints: string[];
  outputContract: string;
  workItem?: { issueNumber: number | null; title: string; body: string; acceptanceCriteria: string[] };
  context?: string[];
  resultSchemaFile?: string;
}): ComposedPrompt {
  return composeRolePrompt({ title: "Factory build task", ...input });
}
