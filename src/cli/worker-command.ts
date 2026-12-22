import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import { GhGitHubProvider } from "../adapters/github/gh-provider.js";
import { ProjectService } from "../projects/index.js";
import { runRemoteOperation } from "../remote/operations.js";
import { executeWork, type WorkDependencies, type WorkResult } from "./work-command.js";
import { loadConfig, type CliContext } from "./runtime.js";

export interface WorkerPassResult {
  processed: Array<{
    workItemId: string;
    issueNumber: number;
    result: WorkResult;
    comment?: string;
  }>;
}

export interface WorkerDependencies extends WorkDependencies {
  githubClient?: GitHubReader & GitHubWriter;
}

/**
 * One scheduler pass: picks authorized work items without an active run, up to
 * `execution.max_concurrent_runs`, and drives each until its next human gate or
 * failure. Every outcome is mirrored as a comment on the GitHub issue.
 */
export async function executeWorkerPass(context: CliContext, dependencies: WorkerDependencies = {}): Promise<WorkerPassResult> {
  const { config, configHash } = await loadConfig(context.runtime);
  new ProjectService(context.database).register({
    id: config.project.id,
    name: config.project.name,
    repositoryOwner: config.project.repository.owner,
    repositoryName: config.project.repository.name,
    repositoryRemote: config.project.repository.remote,
    githubProjectOwner: config.project.github_project.owner,
    githubProjectNumber: config.project.github_project.number,
    config,
    configHash,
  });
  const maxRuns = Math.max(1, config.execution.max_concurrent_runs);
  const rows = context.database.prepare(`
    SELECT w.id, w.github_issue_number
    FROM work_items w
    WHERE w.project_id = ?
      AND w.ready_authorized_at IS NOT NULL
      AND w.github_issue_number IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM runs r WHERE r.work_item_id = w.id AND r.completed_at IS NULL
      )
    ORDER BY w.ready_authorized_at, w.id
    LIMIT ?
  `).all(config.project.id, maxRuns) as Array<{ id: string; github_issue_number: number }>;

  const github = dependencies.githubClient ?? dependencies.github ?? new GhGitHubProvider({
    repository: `${config.project.repository.owner}/${config.project.repository.name}`,
    owner: config.project.github_project.owner,
    projectNumber: config.project.github_project.number,
    testBranch: config.branches.test,
  });

  const processed: WorkerPassResult["processed"] = [];
  for (const row of rows) {
    const result = await executeWork(context, { issue: Number(row.github_issue_number) }, {
      ...dependencies,
      github: dependencies.github ?? github,
    });
    const run = context.repository.getRun(result.runId);
    const commentLines = [
      `[factory] run \`${result.runId}\` is now in \`${result.state}\`.`,
      ...(result.failure ? [`Failure: \`${result.failure.code}\` — ${result.failure.message}`] : []),
      ...(result.detail && !result.failure ? [`Detail: ${result.detail}`] : []),
      ...(result.next ? [`Next: ${result.next}`] : []),
    ];
    const commentId = await runRemoteOperation(context.repository, {
      key: `worker:${result.runId}:status:${result.state}:${run.headSha ?? "no-head"}:${result.failure?.code ?? "ok"}`,
      type: "status_comment",
      runId: result.runId,
      payload: { state: result.state, headSha: run.headSha, failure: result.failure?.code ?? null },
      ...(run.headSha ? { expectedHeadSha: run.headSha } : {}),
      execute: (operation) => github.addComment(Number(row.github_issue_number), commentLines.join("\n"), operation),
      reference: (comment) => String(comment.id),
    });
    processed.push({
      workItemId: String(row.id),
      issueNumber: Number(row.github_issue_number),
      result,
      comment: commentId,
    });
  }
  return { processed };
}
