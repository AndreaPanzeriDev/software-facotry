import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import { AgentRunner } from "../agents/runner.js";
import type { AgentProvider } from "../agents/provider.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { QaResult } from "../contracts/generated/qa-result.js";
import type { SecurityResult } from "../contracts/generated/security-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { GitRepository } from "../git/git-repository.js";
import type { RunRepository } from "../persistence/runs.js";
import type { WorkRepository } from "../persistence/work.js";
import { SkillRegistry } from "../skills/registry.js";
import { VendoredSkillRegistry } from "../skills/vendored-registry.js";
import { buildTaskPackage } from "../tasks/task-package.js";
import { composeRolePrompt } from "../tasks/prompt.js";
import { assertWorktreeUntouched, recordArtifacts } from "../verification/guards.js";
import type { WorkflowService } from "../workflow/service.js";

/** Vendored method skills used by the QA role. */
export const QA_SKILLS = [
  "softaworks:qa-test-planner",
  "anthropics:testing-strategy",
  "mattpocock:tdd",
  "mattpocock:diagnosing-bugs",
  "antfu:vitest",
  "currents-dev:playwright-best-practices",
  "superpowers:verification-before-completion",
];

/** Vendored skill used by the diff-scoped security review. */
export const SECURITY_SKILLS = ["super-board:pr-security-review"];

/** Security findings at or above this confidence block the run. */
export const SECURITY_BLOCKING_CONFIDENCE = 0.8;

export interface QaServiceOptions {
  registry?: SkillRegistry;
  vendored?: VendoredSkillRegistry;
}

export interface QaOutcome {
  status: "passed" | "changes_requested" | "unverified";
  reasons: string[];
  findings: string[];
  qa: AttemptResult;
  security: AttemptResult;
}

const QA_CONSTRAINTS = [
  "Do not modify any file inside the worktree; write scratch files only in the scratch directory.",
  "Do not create commits, branches, tags or pushes; do not open pull requests; do not change project state.",
  "Read the acceptance criteria and the raw diff before the builder's report.",
  "A criterion you could not prove is unverified, never passed.",
];

const SECURITY_CONSTRAINTS = [
  "Read-only: do not modify files, commit, push or change project state.",
  "Review only the diff between the base and the reviewed HEAD.",
  "Report only concrete, exploitable defects introduced by this change.",
];

export class QaService {
  private readonly registry: SkillRegistry;
  private readonly vendored: VendoredSkillRegistry;
  private readonly runner: AgentRunner;

  constructor(
    private readonly repository: RunRepository,
    private readonly work: WorkRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
    options: QaServiceOptions = {},
  ) {
    this.registry = options.registry ?? SkillRegistry.load();
    this.vendored = options.vendored ?? VendoredSkillRegistry.load();
    this.runner = new AgentRunner(repository, {
      roleResultSchemas: { qa: "qa-result.schema.json", security_review: "security-result.schema.json" },
    });
  }

  /** Runs QA and the diff-scoped security review on the current HEAD and decides the transition. */
  async executeQa(input: {
    runId: string;
    qaProvider: AgentProvider;
    securityProvider: AgentProvider;
    project: TaskEnvelope["project"];
    model?: string;
    securityModel?: string;
    privacyApproved?: boolean;
    maxSeconds?: number;
  }): Promise<QaOutcome> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "qa") {
      throw new FactoryError({ code: "invalid_qa_state", message: `Cannot run QA from ${run.state}` });
    }
    const headSha = run.headSha;
    if (!headSha) throw new FactoryError({ code: "head_missing", message: "QA requires a run HEAD" });
    const workItem = this.work.getWorkItem(run.workItemId);
    const worktreePath = this.git.worktreePathFor(run.id);
    const scratchPath = resolve(worktreePath, "..", `${run.id}-qa`);
    await mkdir(scratchPath, { recursive: true });
    await assertWorktreeUntouched(this.git, worktreePath, headSha, "qa_modified_branch");

    const qaAttemptId = `attempt-qa-${randomUUID()}`;
    const qaTask = this.buildTask({
      runId: run.id,
      role: "qa",
      taskId: `task-qa-${randomUUID()}`,
      attemptId: qaAttemptId,
      worktreePath,
      allowedTools: ["read", "write", "shell", "git_local"],
      instructions: QA_CONSTRAINTS,
      project: input.project,
      ...(input.maxSeconds === undefined ? {} : { maxSeconds: input.maxSeconds }),
      prompt: composeRolePrompt({
        title: "Factory QA task",
        internal: this.internalSkill("factory-qa"),
        vendored: this.vendoredSkills(QA_SKILLS),
        constraints: QA_CONSTRAINTS,
        outputContract: [
          "Return exactly one JSON object, without markdown or commentary.",
          "Top-level fields: schema_version (1), attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work, result.",
          `attempt_id must be ${qaAttemptId}.`,
          `head_sha must be ${headSha}.`,
          "artifacts entries need id, type, uri, sha256, head_sha, media_type, privacy and metadata; every artifact must be tied to the reviewed HEAD.",
          "result must contain acceptance_results (one entry per acceptance criterion) and test_gaps.",
          `Scratch directory: ${scratchPath}`,
        ].join("\n"),
        workItem: {
          issueNumber: workItem.githubIssueNumber,
          title: workItem.title,
          body: workItem.body,
          acceptanceCriteria: workItem.acceptanceCriteria,
        },
        context: [
          `Workspace (read and run only): ${worktreePath}`,
          `Reviewed HEAD: ${headSha}`,
          `Base SHA: ${run.baseSha}`,
          `Scratch directory for temporary files: ${scratchPath}`,
        ],
        resultSchemaFile: "qa-result.schema.json",
      }),
      inputs: { scratch_path: scratchPath, base_sha: run.baseSha, head_sha: headSha },
    });
    const qaAttempt = await this.runner.execute({
      provider: input.qaProvider,
      task: qaTask,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: { ...this.registry.versions(), ...this.vendored.versions(QA_SKILLS) },
    });
    if (qaAttempt.status !== "completed") {
      throw new FactoryError({
        code: "qa_not_completed",
        message: `QA ended with status ${qaAttempt.status}`,
        details: { status: qaAttempt.status, failure: qaAttempt.failure_reason ?? null },
      });
    }
    await assertWorktreeUntouched(this.git, worktreePath, headSha, "qa_modified_branch");
    await recordArtifacts(this.repository, {
      runId: run.id,
      headSha,
      artifacts: qaAttempt.artifacts,
      attemptId: qaAttemptId,
      privacyApproved: input.privacyApproved === true,
    });
    const qaResult = qaAttempt.result as unknown as QaResult;

    const securityAttemptId = `attempt-security-${randomUUID()}`;
    const securityTask = this.buildTask({
      runId: run.id,
      role: "security_review",
      taskId: `task-security-${randomUUID()}`,
      attemptId: securityAttemptId,
      worktreePath,
      allowedTools: ["read", "shell", "git_local"],
      instructions: SECURITY_CONSTRAINTS,
      project: input.project,
      ...(input.maxSeconds === undefined ? {} : { maxSeconds: input.maxSeconds }),
      prompt: composeRolePrompt({
        title: "Factory security review task",
        internal: this.internalSkill("factory-security-review"),
        vendored: this.vendoredSkills(SECURITY_SKILLS),
        constraints: SECURITY_CONSTRAINTS,
        outputContract: [
          "Return exactly one JSON object, without markdown or commentary.",
          "Top-level fields: schema_version (1), attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work, result.",
          `attempt_id must be ${securityAttemptId}.`,
          `head_sha must be ${headSha}.`,
          "result must contain scope (base_sha, head_sha, files_reviewed) and findings (possibly empty).",
        ].join("\n"),
        workItem: {
          issueNumber: workItem.githubIssueNumber,
          title: workItem.title,
          body: workItem.body,
          acceptanceCriteria: workItem.acceptanceCriteria,
        },
        context: [
          `Workspace (read and run only): ${worktreePath}`,
          `Reviewed HEAD: ${headSha}`,
          `Base SHA: ${run.baseSha}`,
          `Review only the diff between the base SHA and the reviewed HEAD, for example: git diff ${run.baseSha}..${headSha}`,
        ],
        resultSchemaFile: "security-result.schema.json",
      }),
      inputs: { base_sha: run.baseSha, head_sha: headSha },
    });
    const securityAttempt = await this.runner.execute({
      provider: input.securityProvider,
      task: securityTask,
      ...(input.securityModel ? { model: input.securityModel } : {}),
      skillVersions: { ...this.registry.versions(), ...this.vendored.versions(SECURITY_SKILLS) },
    });
    if (securityAttempt.status !== "completed") {
      throw new FactoryError({
        code: "security_review_not_completed",
        message: `Security review ended with status ${securityAttempt.status}`,
        details: { status: securityAttempt.status, failure: securityAttempt.failure_reason ?? null },
      });
    }
    await assertWorktreeUntouched(this.git, worktreePath, headSha, "qa_modified_branch");
    await recordArtifacts(this.repository, {
      runId: run.id,
      headSha,
      artifacts: securityAttempt.artifacts,
      attemptId: securityAttemptId,
      privacyApproved: input.privacyApproved === true,
    });
    const securityResult = securityAttempt.result as unknown as SecurityResult;

    const round = this.repository.nextReviewRound(run.id);
    const findings: string[] = [];
    const blockers: string[] = [];
    const reasons: string[] = [];
    let unverified = false;
    const record = (finding: {
      owner: "build" | "qa";
      class: "Gap" | "Bug" | "Verification miss";
      severity: "blocker" | "should_fix";
      location: string;
      description: string;
      evidence: string[];
    }): string => {
      const id = `${run.id}-F${round}-${findings.length + 1}`;
      this.repository.recordFinding({ id, runId: run.id, reviewRound: round, introducedHeadSha: headSha, ...finding });
      findings.push(id);
      return id;
    };

    const reported = new Set(qaResult.acceptance_results.map((entry) => entry.criterion));
    for (const criterion of workItem.acceptanceCriteria) {
      if (!reported.has(criterion)) {
        unverified = true;
        record({ owner: "qa", class: "Verification miss", severity: "should_fix", location: "acceptance criteria", description: `No QA result for criterion: ${criterion}`, evidence: [] });
        reasons.push(`criterion not reported: ${criterion}`);
      }
    }
    for (const entry of qaResult.acceptance_results) {
      if (entry.status === "failed") {
        blockers.push(record({ owner: "build", class: "Gap", severity: "blocker", location: "acceptance criteria", description: `Criterion failed: ${entry.criterion}`, evidence: entry.evidence }));
        reasons.push(`criterion failed: ${entry.criterion}`);
      } else if (entry.status === "unverified") {
        unverified = true;
        record({ owner: "qa", class: "Verification miss", severity: "should_fix", location: "acceptance criteria", description: `Criterion unverified: ${entry.criterion}`, evidence: entry.evidence });
        reasons.push(`criterion unverified: ${entry.criterion}`);
      }
    }
    for (const gap of qaResult.test_gaps) {
      const owner = gap.needs_product_change ? "build" : "qa";
      const evidence = gap.witness ? [gap.witness] : [];
      if (gap.severity === "high") {
        blockers.push(record({ owner, class: "Verification miss", severity: "blocker", location: "test coverage", description: gap.description, evidence }));
        reasons.push(`high test gap: ${gap.description}`);
      } else {
        record({ owner, class: "Verification miss", severity: "should_fix", location: "test coverage", description: gap.description, evidence });
      }
    }
    for (const finding of securityResult.findings) {
      const blocking = (finding.severity === "high" || finding.severity === "medium")
        && finding.confidence >= SECURITY_BLOCKING_CONFIDENCE;
      const entry = {
        owner: "build" as const,
        class: "Bug" as const,
        location: finding.location,
        description: `${finding.category}: ${finding.description}`,
        evidence: [finding.exploit_scenario],
      };
      if (blocking) {
        blockers.push(record({ ...entry, severity: "blocker" }));
        reasons.push(`security finding: ${finding.category} (${finding.location})`);
      } else {
        record({ ...entry, severity: "should_fix" });
      }
    }

    if (blockers.length > 0) {
      this.workflow.bounceToBuild(run.id, { headSha, reason: "qa blockers", payload: { findings: blockers } });
      return { status: "changes_requested", reasons, findings, qa: qaAttempt, security: securityAttempt };
    }
    if (unverified) {
      return { status: "unverified", reasons, findings, qa: qaAttempt, security: securityAttempt };
    }
    this.workflow.dispatch("QA_PASSED", run.id, { headSha });
    return { status: "passed", reasons, findings, qa: qaAttempt, security: securityAttempt };
  }

  private buildTask(input: {
    runId: string;
    role: "qa" | "security_review";
    taskId: string;
    attemptId: string;
    worktreePath: string;
    allowedTools: TaskEnvelope["allowed_tools"];
    instructions: string[];
    project: TaskEnvelope["project"];
    maxSeconds?: number;
    prompt: { prompt: string; skills: string[] };
    inputs: Record<string, unknown>;
  }): TaskEnvelope {
    const run = this.repository.getRun(input.runId);
    const workItem = this.work.getWorkItem(run.workItemId);
    return {
      ...buildTaskPackage({
        run,
        workItem,
        taskId: input.taskId,
        attemptId: input.attemptId,
        role: input.role,
        workspacePath: input.worktreePath,
        allowedTools: input.allowedTools,
        contextPolicy: {
          allow_source: true,
          allow_diff: true,
          allow_builder_summary: false,
          allow_external_docs: true,
          allowed_paths: ["."],
        },
        project: input.project,
        constraints: { instructions: input.instructions },
        budget: { max_seconds: input.maxSeconds ?? 1800 },
      }),
      prompt: input.prompt.prompt,
      inputs: { skills: input.prompt.skills, ...input.inputs },
    };
  }

  private internalSkill(id: string): { id: string; version: string; prompt: string } {
    return { id, version: this.registry.get(id).version, prompt: this.registry.prompt(id) };
  }

  private vendoredSkills(ids: string[]): Array<{ id: string; version: string; prompt: string }> {
    return ids.map((id) => ({
      id,
      version: this.vendored.get(id).pinned_commit.slice(0, 12),
      prompt: this.vendored.prompt(id),
    }));
  }

}
