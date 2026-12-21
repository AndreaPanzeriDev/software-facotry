import { randomUUID } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import type { AgentProvider } from "../agents/provider.js";
import type { ProjectAgentRunner } from "../agents/runner.js";
import type { ResearchResult } from "../contracts/generated/research-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { WorkRepository } from "../persistence/work.js";
import { SkillRegistry } from "../skills/registry.js";

export class ResearchService {
  constructor(
    private readonly repository: WorkRepository,
    private readonly runner: ProjectAgentRunner,
  ) {}

  async research(input: {
    projectId: string;
    baseSha: string;
    workspacePath: string;
    question: string;
    environment?: ResearchResult["environment"];
    workItemId?: string;
    attemptId?: string;
    taskId?: string;
    provider: AgentProvider;
    model?: string;
    skillVersions?: Record<string, string>;
  }): Promise<ResearchResult> {
    const task: TaskEnvelope = {
      schema_version: 1,
      task_id: input.taskId ?? `task-research-${randomUUID()}`,
      run_id: `project:${input.projectId}`,
      attempt_id: input.attemptId ?? `attempt-research-${randomUUID()}`,
      role: "docs_research",
      project: { id: input.projectId, name: input.projectId, repository: { owner: "project", name: "project", remote: "https://github.com/project/project" } },
      work_item: {
        id: input.workItemId ?? "research",
        github_issue_number: null,
        title: "Documentation research",
        body: input.question,
        acceptance_criteria: [],
      },
      base_sha: input.baseSha,
      workspace_path: input.workspacePath,
      allowed_tools: ["read", "web_search", "web_fetch"],
      context_policy: {
        allow_source: true,
        allow_diff: false,
        allow_builder_summary: false,
        allow_external_docs: true,
        allowed_paths: ["."],
      },
      constraints: { instructions: ["Prefer official sources. Every instruction must cite a recorded source."] },
      inputs: { question: input.question, ...(input.environment ? { environment: input.environment } : {}) },
      budget: { max_seconds: 300 },
    };

    const attempt = await this.runner.execute({
      provider: input.provider,
      task,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: input.skillVersions ?? SkillRegistry.load().versions(),
    });
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: "research_not_completed",
        message: `Research ended with status ${attempt.status}`,
        details: { status: attempt.status, failure: attempt.failure_reason ?? null },
      });
    }
    const result = attempt.result as ResearchResult;
    const sourceUrls = new Set(result.sources.map((source) => source.url));
    for (const guidance of result.guidance) {
      for (const url of guidance.source_urls) {
        if (!sourceUrls.has(url)) {
          throw new FactoryError({
            code: "research_source_unrecorded",
            message: `Guidance cites a source that was not recorded: ${url}`,
          });
        }
      }
    }
    this.repository.createResearchRecord({
      id: `research-${randomUUID()}`,
      projectId: input.projectId,
      ...(input.workItemId ? { workItemId: input.workItemId } : {}),
      question: { question: input.question, ...(input.environment ? { environment: input.environment } : {}) },
      result,
    });
    return result;
  }
}
