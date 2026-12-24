import { randomUUID } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import { AgentRunner } from "../agents/runner.js";
import type { AgentProvider } from "../agents/provider.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { BuildResult } from "../contracts/generated/build-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { GitRepository } from "../git/git-repository.js";
import type { RunRecord, RunRepository } from "../persistence/runs.js";
import type { WorkItemKind, WorkRepository } from "../persistence/work.js";
import { runPreflight } from "../planning/preflight.js";
import { runRemoteOperation } from "../remote/operations.js";
import { SkillRegistry } from "../skills/registry.js";
import { VendoredSkillRegistry } from "../skills/vendored-registry.js";
import { buildTaskPackage } from "../tasks/task-package.js";
import { QuestionService } from "../questions/index.js";
import type { WorkflowService } from "../workflow/service.js";
import { buildSkillsFor, composeBuildPrompt } from "./skill-composition.js";

export interface BuildServiceOptions {
  registry?: SkillRegistry;
  vendored?: VendoredSkillRegistry;
  forbiddenPaths?: string[];
  allowAgentCommits?: boolean;
}

const COMMIT_TYPES: Record<WorkItemKind, string> = {
  feature: "feat",
  bug: "fix",
  refactor: "refactor",
  "tech-debt": "refactor",
  tests: "test",
  docs: "docs",
};

const BUILD_CONSTRAINTS = [
  "Do not create commits, tags or branches: the Core commits your changes.",
  "Do not push, open pull requests, comment on issues or change project state.",
  "Stay inside the assigned worktree.",
  "Do not weaken validation, security, accessibility or data protection.",
];

export type BuildExecutionResult =
  | { status: "completed"; result: AttemptResult; headSha: string; worktreePath: string }
  | { status: "needs_input"; result: AttemptResult; questions: NonNullable<AttemptResult["questions"]>; remainingWork: string[]; headSha: string; worktreePath: string };

export class BuildService {
  private readonly registry: SkillRegistry;
  private readonly vendored: VendoredSkillRegistry;
  private readonly forbiddenPaths: string[];
  private readonly allowAgentCommits: boolean;

  constructor(
    private readonly repository: RunRepository,
    private readonly work: WorkRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
    options: BuildServiceOptions = {},
  ) {
    this.registry = options.registry ?? SkillRegistry.load();
    this.vendored = options.vendored ?? VendoredSkillRegistry.load();
    this.forbiddenPaths = [...new Set([".factory", ".git", ...(options.forbiddenPaths ?? [])])];
    this.allowAgentCommits = options.allowAgentCommits ?? false;
  }

  /** Creates the run and its isolated worktree from the production branch. */
  async startRun(input: {
    projectId: string;
    workItemId: string;
    productionBranch: string;
    testBranch: string;
    verificationCommands: string[];
    configHash: string;
    skillBundleVersion: string;
    policyVersion: string;
    featurePrefix?: string;
    blockers?: Array<{ id: string; closed: boolean }>;
  }): Promise<{ run: RunRecord; worktreePath: string; branch: string }> {
    const workItem = this.work.getWorkItem(input.workItemId);
    const preflight = runPreflight({
      workItem,
      hasActiveRun: this.repository.getActiveRun(input.workItemId) !== null,
      blockers: input.blockers ?? [],
      verificationCommands: input.verificationCommands,
      productionBranch: input.productionBranch,
      testBranch: input.testBranch,
    });
    if (preflight.status !== "passed") {
      throw new FactoryError({
        code: "preflight_failed",
        message: "The work item does not satisfy the preflight gates",
        details: { checks: preflight.checks },
      });
    }

    const runId = `run-${input.workItemId}-${randomUUID()}`;
    const branch = `${input.featurePrefix ?? "factory/"}${runId}`;
    const worktreePath = this.git.worktreePathFor(runId);
    const worktree = await this.git.createWorktree({ worktreePath, branch, baseBranch: input.productionBranch });
    try {
      const run = this.repository.createRun({
        id: runId,
        workItemId: input.workItemId,
        projectId: input.projectId,
        baseBranch: input.productionBranch,
        testBranch: input.testBranch,
        baseSha: worktree.baseSha,
        skillBundleVersion: input.skillBundleVersion,
        policyVersion: input.policyVersion,
        configHash: input.configHash,
      });
      this.workflow.dispatch("PREFLIGHT_PASSED", run.id);
      return { run: this.repository.getRun(run.id), worktreePath, branch };
    } catch (error) {
      await this.git.removeWorktree(worktreePath).catch(() => undefined);
      throw error;
    }
  }

  /** Runs the build role, verifies the produced change and lets the Core commit and push it. */
  async executeBuild(input: {
    runId: string;
    provider: AgentProvider;
    project: TaskEnvelope["project"];
    model?: string;
    maxSeconds?: number;
  }): Promise<BuildExecutionResult> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "building") {
      throw new FactoryError({ code: "invalid_build_state", message: `Cannot build from ${run.state}` });
    }
    const workItem = this.work.getWorkItem(run.workItemId);
    const worktreePath = this.git.worktreePathFor(run.id);
    const skillIds = buildSkillsFor(workItem.kind);
    const taskId = `task-build-${randomUUID()}`;
    const attemptId = `attempt-build-${randomUUID()}`;
    const clarifications = new QuestionService(this.repository.database, this.workflow).historyText(workItem.id, run.id);

    const composed = composeBuildPrompt({
      internal: {
        id: "factory-build",
        version: this.registry.get("factory-build").version,
        prompt: this.registry.prompt("factory-build"),
      },
      vendored: skillIds.map((id) => ({
        id,
        version: this.vendored.get(id).pinned_commit.slice(0, 12),
        prompt: this.vendored.prompt(id),
      })),
      constraints: [
        ...BUILD_CONSTRAINTS,
        ...this.forbiddenPaths.map((path) => `Never write under ${path}/.`),
      ],
      outputContract: [
        "Return exactly one JSON object, without markdown or commentary.",
        "Top-level fields: schema_version (1), attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work, result.",
        "attempt_id must be " + attemptId + ".",
        `head_sha must be ${run.baseSha}: the worktree HEAD, because you do not create commits.`,
        "When status is completed, result must contain implementation_summary, acceptance_claims (one entry per acceptance criterion) and decisions.",
        "acceptance_claims array entries need criterion, implementation and evidence fields; decisions entries need question, choice, rationale and alternatives.",
        "If a human decision is genuinely blocking, use status needs_input, put 1-8 decision objects in top-level questions ({question, context, recommended_answer, options}), and omit result; never commit.",
        "A claim is not a verification: QA checks every claim independently.",
      ].join("\n"),
      workItem: {
        issueNumber: workItem.githubIssueNumber,
        title: workItem.title,
        body: workItem.body,
        acceptanceCriteria: workItem.acceptanceCriteria,
      },
      context: [
        `Workspace: ${worktreePath}`,
        `Base SHA (the worktree HEAD): ${run.baseSha}`,
        `Branch: ${run.baseBranch} is the base; your changes stay uncommitted in the worktree.`,
        ...(run.analysisBrief ? [`Analysis brief from the clarification phase:\n${run.analysisBrief}`] : []),
        ...(clarifications ? [`Human answers to clarification questions (apply these decisions):\n${clarifications}`] : []),
        "If files from a previous uncommitted attempt are already present, inspect them and continue rather than discarding them.",
      ],
      resultSchemaFile: "build-result.schema.json",
    });

    const task: TaskEnvelope = {
      ...buildTaskPackage({
        run,
        workItem,
        taskId,
        attemptId,
        workspacePath: worktreePath,
        allowedTools: ["read", "write", "shell", "git_local"],
        contextPolicy: {
          allow_source: true,
          allow_diff: true,
          allow_builder_summary: false,
          allow_external_docs: true,
          allowed_paths: ["."],
        },
        project: input.project,
        constraints: { instructions: BUILD_CONSTRAINTS },
        budget: { max_seconds: input.maxSeconds ?? 1800 },
      }),
      prompt: composed.prompt,
      inputs: {
        skills: composed.skills,
        ...(run.analysisBrief ? { analysis_brief: run.analysisBrief } : {}),
        ...(clarifications ? { clarifications } : {}),
      },
    };

    const runner = new AgentRunner(this.repository, { roleResultSchemas: { build: "build-result.schema.json" } });
    const attempt = await runner.execute({
      provider: input.provider,
      task,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: { ...this.registry.versions(), ...this.vendored.versions(skillIds) },
    });
    if (attempt.status === "needs_input") {
      const currentHead = await this.git.currentHead(worktreePath);
      if (!this.allowAgentCommits && currentHead !== run.baseSha) {
        throw new FactoryError({
          code: "agent_committed_changes",
          message: "The build role created commits while requesting input; only the Core may commit",
          details: { expected: run.baseSha, actual: currentHead },
        });
      }
      return {
        status: "needs_input" as const,
        result: attempt,
        questions: attempt.questions ?? [],
        remainingWork: attempt.remaining_work,
        headSha: run.baseSha,
        worktreePath,
      };
    }
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: "build_not_completed",
        message: `Build ended with status ${attempt.status}`,
        details: { status: attempt.status, remainingWork: attempt.remaining_work, failure: attempt.failure_reason ?? null },
      });
    }
    const result = attempt.result as unknown as BuildResult;

    const head = await this.git.currentHead(worktreePath);
    if (!this.allowAgentCommits && head !== run.baseSha) {
      throw new FactoryError({
        code: "agent_committed_changes",
        message: "The build role created commits; only the Core may commit",
        details: { expected: run.baseSha, actual: head },
      });
    }
    if (attempt.head_sha !== run.baseSha) {
      throw new FactoryError({
        code: "build_result_head_mismatch",
        message: "The build result does not report the worktree base HEAD",
        details: { expected: run.baseSha, reported: attempt.head_sha },
      });
    }

    const changedPaths = await this.git.changedPaths(worktreePath);
    if (changedPaths.length === 0) {
      throw new FactoryError({ code: "build_no_changes", message: "The build produced no changes" });
    }
    for (const path of changedPaths) {
      const normalized = path.replace(/\\/g, "/");
      for (const forbidden of this.forbiddenPaths) {
        const prefix = forbidden.replace(/\\/g, "/").replace(/\/$/, "");
        if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
          throw new FactoryError({
            code: "build_forbidden_path",
            message: `The build touched a forbidden path: ${path}`,
            details: { path, forbidden: prefix },
          });
        }
      }
    }

    const commitType = COMMIT_TYPES[workItem.kind ?? "feature"];
    const subject = workItem.title.replace(/\s+/g, " ").trim().slice(0, 72);
    const commitSha = await this.git.commit({
      worktreePath,
      paths: changedPaths,
      message: `${commitType}: ${subject}\n\n${result.implementation_summary}`,
    });
    await runRemoteOperation(this.repository, {
      key: `${run.id}:push:${commitSha}`,
      type: "push_branch",
      runId: run.id,
      payload: { branch: await this.git.currentBranch(worktreePath), headSha: commitSha },
      expectedHeadSha: commitSha,
      execute: () => this.git.push({ worktreePath }),
      reference: (pushed) => pushed,
    });
    this.workflow.dispatch("BUILD_COMPLETED", run.id, { headSha: commitSha });
    return { status: "completed" as const, result: attempt, headSha: commitSha, worktreePath };
  }
}
