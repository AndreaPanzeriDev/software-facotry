import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { FactoryError } from "../errors/factory-error.js";
import { GitRepository } from "../git/git-repository.js";
import type { CliContext } from "./runtime.js";
import { loadConfig, projectRoot } from "./runtime.js";

const TERMINAL_STATES = new Set(["done", "cancelled", "failed"]);

interface RunRow {
  id: string;
  state: string;
  projectId?: string;
}

/**
 * Removes feature worktrees and role scratch directories of terminal runs (or one
 * specific terminal run). Active runs and worktrees that belong to someone else are
 * never touched.
 */
export async function executePrune(context: CliContext, options: { runId?: string } = {}): Promise<{ removed: string[] }> {
  const { config } = await loadConfig(context.runtime);
  let runs: RunRow[];
  if (options.runId) {
    const run = context.repository.getRun(options.runId);
    if (run.projectId !== config.project.id) {
      throw new FactoryError({ code: "run_project_mismatch", message: `Run ${run.id} belongs to ${run.projectId}, not to ${config.project.id}` });
    }
    if (!TERMINAL_STATES.has(run.state)) {
      throw new FactoryError({
        code: "run_not_terminal",
        message: `Refusing to prune worktrees of a run in state ${run.state}`,
        details: { runId: run.id, state: run.state },
      });
    }
    runs = [{ id: run.id, state: run.state }];
  } else {
    const rows = context.database.prepare(
      "SELECT id, state FROM runs WHERE project_id = ? AND state IN ('done', 'cancelled', 'failed') ORDER BY created_at",
    ).all(config.project.id) as Array<{ id: string; state: string }>;
    runs = rows.map((row) => ({ id: String(row.id), state: String(row.state) }));
  }

  const git = new GitRepository({ repositoryPath: projectRoot(context.runtime) });
  const removed: string[] = [];
  for (const run of runs) {
    const featurePath = git.worktreePathFor(run.id);
    if (existsSync(featurePath)) {
      await git.removeWorktree(featurePath, { force: true });
      removed.push(featurePath);
    }
    for (const suffix of ["-qa", "-review"]) {
      const scratch = git.scratchPathFor(run.id, suffix);
      if (existsSync(scratch)) {
        await rm(scratch, { recursive: true, force: true });
        removed.push(scratch);
      }
    }
  }
  await git.pruneWorktrees();
  return { removed };
}
