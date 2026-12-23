import { createHash } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import { AgentRunner } from "../agents/runner.js";
import type { AgentProvider } from "../agents/provider.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { GitRepository } from "../git/git-repository.js";
import type { RunRepository } from "../persistence/runs.js";
import type { WorkRepository } from "../persistence/work.js";
import { runRemoteOperation } from "../remote/operations.js";
import type { WorkflowService } from "../workflow/service.js";
import { DocumentationPipeline, type DocumentationPaths, type DocumentationResult } from "./pipeline.js";

export interface DocumentationServiceOptions {
  maxRounds?: number;
  maxSeconds?: number;
  screenshotMaxBytes?: number;
  privacy?: "local" | "review_required" | "publishable";
}

const ROLE_SCHEMAS = {
  docs_user: "user-doc-result.schema.json",
  docs_technical: "technical-doc-result.schema.json",
  docs_review: "docs-review-result.schema.json",
};

/**
 * Documentation lane of a run: the black-box user manual, the linked technical manual,
 * the feature map and the documentation review, committed by the Core on the run branch.
 */
export class DocumentationService {
  constructor(
    private readonly repository: RunRepository,
    private readonly work: WorkRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
    private readonly paths: DocumentationPaths,
    private readonly options: DocumentationServiceOptions = {},
  ) {}

  async executeDocumentation(input: {
    runId: string;
    project: TaskEnvelope["project"];
    previewUrl: string;
    providers: { user: AgentProvider; technical: AgentProvider; review: AgentProvider };
    model?: string;
  }): Promise<DocumentationResult> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "documentation") {
      throw new FactoryError({ code: "invalid_documentation_state", message: `Cannot document from ${run.state}` });
    }
    if (!run.headSha) throw new FactoryError({ code: "head_missing", message: "Documentation requires a run HEAD" });
    const worktreePath = this.git.worktreePathFor(run.id);
    const worktreeHead = await this.git.currentHead(worktreePath);
    if (worktreeHead !== run.headSha) {
      throw new FactoryError({
        code: "docs_head_mismatch",
        message: "The worktree HEAD does not match the run HEAD",
        details: { expected: run.headSha, actual: worktreeHead },
      });
    }
    const item = this.work.getWorkItem(run.workItemId);
    let previewedHead = run.headSha;

    const pipeline = new DocumentationPipeline(this.git, this.paths, {
      runner: new AgentRunner(this.repository, { roleResultSchemas: ROLE_SCHEMAS }),
      providers: input.providers,
      ...(input.model ? { model: input.model } : {}),
      ...(this.options.maxRounds ? { maxRounds: this.options.maxRounds } : {}),
      ...(this.options.maxSeconds ? { maxSeconds: this.options.maxSeconds } : {}),
      ...(this.options.screenshotMaxBytes ? { screenshotMaxBytes: this.options.screenshotMaxBytes } : {}),
      commit: async (paths) => {
        const sha = await this.git.commit({
          worktreePath,
          paths,
          message: `docs: update documentation for ${item.title}`,
        });
        await runRemoteOperation(this.repository, {
          key: `${run.id}:docs-push:${sha}`,
          type: "push_documentation",
          runId: run.id,
          payload: { paths, sha },
          expectedHeadSha: sha,
          execute: () => this.git.push({ worktreePath }),
          reference: (pushed) => pushed,
        });
        this.workflow.registerDocumentationCommit(run.id, { headSha: sha, paths });
        // A documentation-only change does not alter what the preview showed. When the
        // preview was ready at the previous HEAD, carry that confirmation to the new one
        // so local approval is still possible without re-confirming the same environment.
        if (this.repository.hasEvidence(`evidence-preview-${run.id}-${previewedHead.slice(0, 12)}`)) {
          this.repository.recordEvidence({
            id: `evidence-preview-${run.id}-${sha.slice(0, 12)}`,
            runId: run.id,
            type: "report",
            uri: `preview://${run.id}/${sha}`,
            sha256: createHash("sha256").update(JSON.stringify({ runId: run.id, previousHead: previewedHead, headSha: sha, paths })).digest("hex"),
            headSha: sha,
            mediaType: "text/uri-list",
            privacy: "local",
            metadata: {
              previewId: `preview-${run.id}-${sha.slice(0, 12)}`,
              status: "ready",
              carriedFromHeadSha: previewedHead,
              reason: "documentation-only commit",
            },
          });
        }
        previewedHead = sha;
        return sha;
      },
      onScreenshot: (record) => {
        this.repository.recordEvidence({
          id: `evidence-docs-${run.id}-${record.sha256.slice(0, 16)}`,
          runId: run.id,
          type: "screenshot",
          uri: record.path,
          sha256: record.sha256,
          headSha: record.headSha,
          mediaType: `image/${record.format}`,
          privacy: this.options.privacy ?? "review_required",
          metadata: { feature_id: record.featureId, description: record.description, bytes: record.bytes },
        });
      },
      discard: async () => {
        const dirty = await this.git.changedPaths(worktreePath);
        if (dirty.length > 0) await this.git.discardChanges({ worktreePath, paths: dirty });
      },
    });

    const result = await pipeline.execute({
      runId: run.id,
      baseSha: run.baseSha,
      headSha: run.headSha,
      worktreePath,
      previewUrl: input.previewUrl,
      project: input.project,
      workItem: {
        id: item.id,
        github_issue_number: item.githubIssueNumber,
        title: item.title,
        body: item.body,
        acceptance_criteria: item.acceptanceCriteria,
      },
    });
    if (result.status === "approved") {
      // Persist the documentation review verdict at this HEAD so later gates (the production PR)
      // judge the reviewed documentation, not just the presence of files.
      this.repository.recordEvidence({
        id: `evidence-docs-review-${run.id}-${result.headSha.slice(0, 12)}`,
        runId: run.id,
        type: "report",
        uri: `factory://docs-review/${run.id}/${result.headSha}`,
        sha256: createHash("sha256").update(JSON.stringify({
          runId: run.id,
          headSha: result.headSha,
          coverage: result.coverage,
          documents: result.documents,
          screenshots: result.screenshots.map((shot) => shot.path),
        })).digest("hex"),
        headSha: result.headSha,
        mediaType: "application/json",
        privacy: "local",
        metadata: {
          verdict: "approved",
          coverage: result.coverage,
          documents: result.documents,
          screenshots: result.screenshots.map((shot) => shot.path),
        },
      });
      this.workflow.dispatch("DOCS_REVIEW_PASSED", run.id, { headSha: result.headSha });
    }
    return result;
  }
}
