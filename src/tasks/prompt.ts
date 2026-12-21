export interface RolePromptInput {
  title: string;
  internal: { id: string; version: string; prompt: string };
  vendored: Array<{ id: string; version: string; prompt: string }>;
  constraints: string[];
  outputContract: string;
}

export interface ComposedPrompt {
  prompt: string;
  skills: string[];
}

/** Builds the single instruction handed to a provider for one role. */
export function composeRolePrompt(input: RolePromptInput): ComposedPrompt {
  const sections: string[] = [
    `# ${input.title}`,
    "",
    `## Role contract — ${input.internal.id} (${input.internal.version})`,
    input.internal.prompt.trim(),
  ];
  for (const skill of input.vendored) {
    sections.push("", `## Method — ${skill.id} (${skill.version})`, skill.prompt.trim());
  }
  sections.push("", "## Constraints", ...input.constraints.map((constraint) => `- ${constraint}`));
  sections.push("", "## Output contract", input.outputContract.trim());
  return {
    prompt: `${sections.join("\n")}\n`,
    skills: input.vendored.map((skill) => skill.id),
  };
}
