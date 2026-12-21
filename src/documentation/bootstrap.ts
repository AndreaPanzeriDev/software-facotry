import type { AgentProvider } from "../agents/provider.js";
import { ProjectAgentRunner } from "../agents/runner.js";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import { GitRepository } from "../git/git-repository.js";
import type { FactoryDatabase } from "../persistence/database.js";
import { WorkRepository } from "../persistence/work.js";
import { runRemoteOperation } from "../remote/operations.js";
import { DocumentationPipeline, type DocumentationPaths, type DocumentationResult } from "./pipeline.js";

export interface BootstrapInput {
  database: FactoryDatabase;
  projectId: string;
  projectRoot: string;
  productionBranch: string;
  paths: DocumentationPaths;
  project: TaskEnvelope["project"];
  workItem: TaskEnvelope["work_item"];
  previewUrl: string;
  providers: { user: AgentProvider; technical: AgentProvider; review: AgentProvider };
  github: GitHubReader & GitHubWriter;
  model?: string;
  maxRounds?: number;
  maxSeconds?: number;
}

export interface BootstrapResult {
  status: "pull_request" | "unchanged" | "incomplete";
  branch: string;
  headSha?: string;
  prNumber?: number;
  prUrl?: string;
  result?: DocumentationResult;
}

/**
 * Creates or aligns the project documentation on a dedicated branch and opens a
 * pull request to the production branch. It never merges.
 */
export async function bootstrapDocumentation(input: BootstrapInput): Promise<BootstrapResult> {
  const git = new GitRepository({ repositoryPath: input.projectRoot });
  const stamp = Date.now();
  const branch = `factory/docs-bootstrap-${stamp}`;
  const worktreePath = git.worktreePathFor(`docs-bootstrap-${stamp}`);
  const worktree = await git.createWorktree({ worktreePath, branch, baseBranch: input.productionBranch });
  const work = new WorkRepository(input.database);

  const pipeline = new DocumentationPipeline(git, input.paths, {
    runner: new ProjectAgentRunner(input.database, input.projectId, {
      roleResultSchemas: {
        docs_user: "user-doc-result.schema.json",
        docs_technical: "technical-doc-result.schema.json",
        docs_review: "docs-review-result.schema.json",
      },
    }),
    providers: input.providers,
    ...(input.model ? { model: input.model } : {}),
    ...(input.maxRounds ? { maxRounds: input.maxRounds } : {}),
    ...(input.maxSeconds ? { maxSeconds: input.maxSeconds } : {}),
    commit: async (paths) => {
      const sha = await git.commit({ worktreePath, paths, message: "docs: bootstrap project documentation" });
      await runRemoteOperation(work, {
        key: `docs-bootstrap:${branch}:push:${sha}`,
        type: "push_documentation",
        payload: { paths, sha },
        expectedHeadSha: sha,
        execute: () => git.push({ worktreePath }),
        reference: (pushed) => pushed,
      });
      return sha;
    },
  });

  const result = await pipeline.execute({
    runId: `project:${input.projectId}`,
    baseSha: worktree.baseSha,
    headSha: worktree.baseSha,
    worktreePath,
    previewUrl: input.previewUrl,
    project: input.project,
    workItem: input.workItem,
  });
  if (result.changedPaths.length === 0) {
    return { status: "unchanged", branch, headSha: result.headSha, result };
  }
  if (result.status !== "approved") {
    return { status: "incomplete", branch, headSha: result.headSha, result };
  }

  const body = [
    "Documentation bootstrap produced by the factory documentation roles.",
    "",
    "## Coverage",
    ...result.coverage.covered.map((id) => `- ${id}`),
    ...(result.coverage.missing.length ? ["", "## Missing", ...result.coverage.missing.map((id) => `- ${id}`)] : []),
    "",
    "## Files",
    ...result.changedPaths.map((path) => `- ${path}`),
  ].join("\n");
  const prUrl = await runRemoteOperation(work, {
    key: `docs-bootstrap:${branch}:pr`,
    type: "create_pull_request",
    payload: { branch, headSha: result.headSha, body },
    expectedHeadSha: result.headSha,
    execute: (operation) => input.github.createPullRequest({
      title: "docs: bootstrap project documentation",
      body,
      baseRefName: input.productionBranch,
      headRefName: branch,
      headRefOid: result.headSha,
      draft: true,
    }, operation),
    reference: (pullRequest) => pullRequest.url,
  });
  return { status: "pull_request", branch, headSha: result.headSha, prUrl, result };
}
