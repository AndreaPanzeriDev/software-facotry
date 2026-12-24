import { randomUUID } from "node:crypto";
import { AgentRunner } from "../agents/runner.js";
import { VendoredSkillRegistry } from "../skills/vendored-registry.js";
import { SkillRegistry } from "../skills/registry.js";
import type { AgentProvider } from "../agents/provider.js";
import { FactoryError } from "../errors/factory-error.js";
import type { AnalysisResult } from "../contracts/generated/analysis-result.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { GitRepository } from "../git/git-repository.js";
import type { RunRepository } from "../persistence/runs.js";
import { WorkRepository } from "../persistence/work.js";
import { QuestionService } from "../questions/index.js";
import { composeRolePrompt } from "../tasks/prompt.js";
import type { WorkflowService } from "../workflow/service.js";

const ANALYSIS_ALWAYS_SKILLS = ["mattpocock:grilling", "mattpocock:domain-modeling"];

export type AnalysisLaneResult =
  | { status: "ready"; brief: string }
  | { status: "needs_input"; questions: NonNullable<AttemptResult["questions"]>; context: string };

/** Read-only pre-build analysis that uses repository facts, research and structured grilling rounds. */
export class AnalysisService {
  private readonly registry = SkillRegistry.load();
  private readonly vendored = VendoredSkillRegistry.load();

  constructor(
    private readonly repository: RunRepository,
    private readonly work: WorkRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
  ) {}

  async executeAnalysis(input: {
    runId: string;
    provider: AgentProvider;
    project: TaskEnvelope["project"];
    model?: string;
    maxSeconds?: number;
  }): Promise<AnalysisLaneResult> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "building") {
      throw new FactoryError({ code: "invalid_analysis_state", message: `Cannot analyze from ${run.state}` });
    }
    if (run.analysisCompleted) {
      return { status: "ready", brief: run.analysisBrief ?? "" };
    }
    const workItem = this.work.getWorkItem(run.workItemId);
    const worktreePath = this.git.worktreePathFor(run.id);
    const history = new QuestionService(this.repository.database, this.workflow).historyText(workItem.id, run.id);
    const skillIds = [...ANALYSIS_ALWAYS_SKILLS, ...(workItem.kind === "bug" ? ["mattpocock:diagnosing-bugs"] : [])];
    const attemptId = `attempt-analysis-${randomUUID()}`;
    const baseSha = run.baseSha;
    const composed = composeRolePrompt({
      title: "Factory analysis and clarification task",
      internal: {
        id: "factory-analysis",
        version: this.registry.get("factory-analysis").version,
        prompt: this.registry.prompt("factory-analysis"),
      },
      vendored: skillIds.map((id) => ({
        id,
        version: this.vendored.get(id).pinned_commit.slice(0, 12),
        prompt: this.vendored.prompt(id),
      })),
      workItem: {
        issueNumber: workItem.githubIssueNumber,
        title: workItem.title,
        body: workItem.body,
        acceptanceCriteria: workItem.acceptanceCriteria,
      },
      context: [
        `Workspace: ${worktreePath}`,
        `Base SHA (worktree HEAD): ${baseSha}`,
        "This is a read-only analysis phase: leave the worktree and git HEAD unchanged.",
        ...(history ? [`Human answers from earlier clarification rounds (do not ask these again):\n${history}`] : []),
      ],
      constraints: [
        "Do not write or edit files. Do not run commands that modify files or git state.",
        "Never create commits, tags, branches, issues, comments or pull requests.",
        "Use the grilling and domain-modeling methods, but return questions in the structured questions field, never as conversational chat text.",
        "Find facts in the repository or external docs yourself; ask the human only for genuine decisions.",
      ],
      outputContract: [
        "Return exactly one JSON object, without markdown or commentary.",
        `attempt_id must be ${attemptId} and head_sha must be ${baseSha}.`,
        "If a human decision blocks progress, set status to \"needs_input\", put the current frontier in top-level questions (each with question and recommended_answer, optional context and options), and omit result.",
        "When the frontier of open decisions is empty, set status to \"completed\" and return result with brief, decisions (array of strings) and research (array of {question, sources, conclusion}).",
      ].join("\n"),
      resultSchemaFile: "analysis-result.schema.json",
    });

    const beforePaths = await this.git.changedPaths(worktreePath);
    const task: TaskEnvelope = {
      schema_version: 1,
      task_id: `task-analysis-${randomUUID()}`,
      run_id: run.id,
      attempt_id: attemptId,
      role: "intake",
      project: input.project,
      work_item: {
        id: workItem.id,
        github_issue_number: workItem.githubIssueNumber,
        title: workItem.title,
        body: workItem.body,
        acceptance_criteria: workItem.acceptanceCriteria,
      },
      base_sha: baseSha,
      workspace_path: worktreePath,
      allowed_tools: ["read", "shell"],
      context_policy: {
        allow_source: true,
        allow_diff: true,
        allow_builder_summary: false,
        allow_external_docs: true,
        allowed_paths: ["."],
      },
      constraints: { instructions: ["Read-only analysis; never modify files, git state or remote state."] },
      inputs: { phase: "analysis", skills: composed.skills, head_sha: baseSha, ...(history ? { clarifications: history } : {}) },
      budget: { max_seconds: input.maxSeconds ?? 900 },
      prompt: composed.prompt,
    };

    const runner = new AgentRunner(this.repository, { roleResultSchemas: { intake: "analysis-result.schema.json" } });
    const attempt = await runner.execute({
      provider: input.provider,
      task,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: { ...this.registry.versions(), ...this.vendored.versions(skillIds) },
    });

    const head = await this.git.currentHead(worktreePath);
    if (head !== baseSha || JSON.stringify(await this.git.changedPaths(worktreePath)) !== JSON.stringify(beforePaths)) {
      throw new FactoryError({ code: "analysis_modified_worktree", message: "The analysis role modified the worktree or git HEAD" });
    }

    if (attempt.status === "needs_input") {
      const questions = attempt.questions ?? [];
      if (questions.length === 0) {
        throw new FactoryError({ code: "questions_required", message: "needs_input analysis returned no questions" });
      }
      return {
        status: "needs_input",
        questions,
        context: attempt.summary,
      };
    }
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: "analysis_not_completed",
        message: `Analysis ended with status ${attempt.status}`,
        details: { status: attempt.status, remainingWork: attempt.remaining_work, failure: attempt.failure_reason ?? null },
      });
    }

    const result = attempt.result as unknown as AnalysisResult;
    const briefLines = [
      result.brief,
      ...(result.decisions.length > 0 ? ["", "Decisions:", ...result.decisions.map((entry) => `- ${entry}`)] : []),
      ...(result.research.length > 0
        ? ["", "Research findings:", ...result.research.map((entry) => `- ${entry.question}: ${entry.conclusion} (${entry.sources.join(", ")})`)]
        : []),
    ].join("\n");
    this.repository.completeAnalysis(run.id, briefLines);
    return { status: "ready", brief: briefLines };
  }
}
