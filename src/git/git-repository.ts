import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { FactoryError } from "../errors/factory-error.js";

const execFileAsync = promisify(execFile);

export interface WorktreeInput {
  worktreePath: string;
  branch: string;
  baseBranch?: string;
}

export interface DiffSummary {
  baseSha: string;
  headSha: string;
  files: Array<{ path: string; status: string; additions: number; deletions: number }>;
}

export class GitRepository {
  private readonly repositoryPath: string;
  private readonly worktreeRoot: string;
  private readonly protectedBranches: Set<string>;

  constructor(options: {
    repositoryPath: string;
    worktreeRoot?: string;
    protectedBranches?: string[];
  }) {
    this.repositoryPath = resolve(options.repositoryPath);
    this.worktreeRoot = resolve(options.worktreeRoot ?? resolve(this.repositoryPath, ".factory/worktrees"));
    this.protectedBranches = new Set(options.protectedBranches ?? ["master", "main", "test"]);
  }

  /** Path inside the configured worktree root; creating it is a separate step. */
  worktreePathFor(name: string): string {
    return resolve(this.worktreeRoot, name);
  }

  /** Modified, staged, renamed and untracked paths in a worktree, as repository-relative paths. */
  async changedPaths(worktreePath: string): Promise<string[]> {
    const output = await this.gitOutputRaw(["-C", resolve(worktreePath), "status", "--porcelain=v1", "-uall"]);
    const paths = new Set<string>();
    for (const line of output.split("\n")) {
      if (line.length < 4) continue;
      const status = line.slice(0, 2);
      let path = line.slice(3).trim();
      if (status.includes("R") || status.includes("C")) {
        const arrow = path.indexOf(" -> ");
        if (arrow >= 0) path = path.slice(arrow + 4);
      }
      if (path.startsWith("\"") && path.endsWith("\"")) path = path.slice(1, -1);
      paths.add(path);
    }
    return [...paths].sort();
  }

  async createWorktree(input: WorktreeInput): Promise<{ path: string; branch: string; baseSha: string }> {
    const baseBranch = input.baseBranch ?? "master";
    this.assertFeatureBranch(input.branch);
    const worktreePath = this.assertWorktreePath(input.worktreePath);
    await mkdir(this.worktreeRoot, { recursive: true });
    await this.git(["check-ref-format", "--branch", input.branch]);
    await this.git(["rev-parse", "--verify", baseBranch]);
    await this.git(["worktree", "add", "-b", input.branch, worktreePath, baseBranch]);
    const baseSha = await this.gitOutput(["-C", worktreePath, "rev-parse", "HEAD"]);
    return { path: worktreePath, branch: input.branch, baseSha };
  }

  async createDetachedWorktree(input: { worktreePath: string; commitSha: string }): Promise<string> {
    const worktreePath = this.assertWorktreePath(input.worktreePath);
    await mkdir(this.worktreeRoot, { recursive: true });
    await this.git(["worktree", "add", "--detach", worktreePath, input.commitSha]);
    return worktreePath;
  }

  async createMergePreview(input: {
    featureWorktreePath: string;
    baseBranch: string;
    expectedHeadSha: string;
  }): Promise<{ path: string; mergeSha: string }> {
    const featurePath = resolve(input.featureWorktreePath);
    const head = await this.gitOutput(["-C", featurePath, "rev-parse", "HEAD"]);
    if (head !== input.expectedHeadSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Feature HEAD changed before merge verification" });
    }
    const scratch = resolve(this.worktreeRoot, `merge-preview-${randomUUID()}`);
    await mkdir(this.worktreeRoot, { recursive: true });
    let baseRef = `origin/${input.baseBranch}`;
    try {
      await this.git(["rev-parse", "--verify", baseRef]);
    } catch {
      baseRef = input.baseBranch;
    }
    try {
      await this.git(["worktree", "add", "--detach", scratch, head]);
      await this.git(["-C", scratch, "merge", "--no-edit", baseRef]);
      return { path: scratch, mergeSha: await this.gitOutput(["-C", scratch, "rev-parse", "HEAD"]) };
    } catch (error) {
      throw new FactoryError({
        code: "merge_preview_failed",
        message: `Unable to merge current ${input.baseBranch} into the feature; inspect ${scratch}`,
        cause: error,
        details: { scratch },
      });
    }
  }

  async removeWorktree(worktreePath: string, options: { force?: boolean } = {}): Promise<void> {
    const path = this.assertWorktreePath(worktreePath);
    await this.git(["worktree", "remove", ...(options.force ? ["--force"] : []), path]);
  }

  /** Path of a sibling scratch directory used by a run's roles (for example `<runId>-qa`). */
  scratchPathFor(runId: string, suffix: string): string {
    return resolve(this.worktreeRoot, `${runId}${suffix}`);
  }

  /** Cleans worktree metadata left behind by deleted directories. */
  async pruneWorktrees(): Promise<void> {
    await this.git(["worktree", "prune"]);
  }

  async inspectDiff(worktreePath: string, baseBranch = "master"): Promise<DiffSummary> {
    const path = resolve(worktreePath);
    const baseSha = await this.gitOutput(["-C", path, "merge-base", "HEAD", baseBranch]);
    const headSha = await this.gitOutput(["-C", path, "rev-parse", "HEAD"]);
    const output = await this.gitOutput(["-C", path, "diff", "--numstat", `${baseSha}...HEAD`]);
    const statusOutput = await this.gitOutput(["-C", path, "diff", "--name-status", `${baseSha}...HEAD`]);
    const statuses = new Map(statusOutput.split("\n").filter(Boolean).map((line) => {
      const [status, file] = line.split("\t");
      return [file, status] as const;
    }));
    const files = output.split("\n").filter(Boolean).map((line) => {
      const [additions, deletions, file] = line.split("\t");
      return {
        path: file ?? "",
        status: statuses.get(file) ?? "M",
        additions: additions === "-" ? 0 : Number(additions),
        deletions: deletions === "-" ? 0 : Number(deletions),
      };
    });
    return { baseSha, headSha, files };
  }

  async commit(input: {
    worktreePath: string;
    paths: string[];
    message: string;
    allowEmpty?: boolean;
  }): Promise<string> {
    const path = resolve(input.worktreePath);
    await this.assertNotProtectedBranch(path);
    if (!input.allowEmpty && input.paths.length === 0) {
      throw new FactoryError({ code: "git_paths_required", message: "Explicit paths are required for a commit" });
    }
    for (const file of input.paths) this.assertSafeCommitPath(file);
    await this.git(["-C", path, "add", "--", ...input.paths]);
    await this.git(["-C", path, "commit", "-m", input.message]);
    return this.gitOutput(["-C", path, "rev-parse", "HEAD"]);
  }

  async push(input: { worktreePath: string; remote?: string }): Promise<string> {
    const path = resolve(input.worktreePath);
    const branch = await this.assertNotProtectedBranch(path);
    await this.git(["-C", path, "push", "-u", input.remote ?? "origin", branch]);
    return this.gitOutput(["-C", path, "rev-parse", "HEAD"]);
  }

  async mergeFeatureIntoTest(input: {
    featureWorktreePath: string;
    testBranch?: string;
    expectedHeadSha: string;
    mergeRoot?: string;
  }): Promise<string> {
    const testBranch = input.testBranch ?? "test";
    const featurePath = resolve(input.featureWorktreePath);
    const head = await this.gitOutput(["-C", featurePath, "rev-parse", "HEAD"]);
    if (head !== input.expectedHeadSha) {
      throw new FactoryError({ code: "head_mismatch", message: "Feature HEAD changed before test integration" });
    }
    const mergeRoot = resolve(input.mergeRoot ?? this.worktreeRoot);
    const scratch = resolve(mergeRoot, `test-merge-${randomUUID()}`);
    await mkdir(mergeRoot, { recursive: true });
    try {
      await this.git(["worktree", "add", "--detach", scratch, testBranch]);
      await this.git(["-C", scratch, "merge", "--no-ff", "--no-edit", head]);
      await this.git(["-C", scratch, "push", "origin", `HEAD:refs/heads/${testBranch}`]);
      const mergeSha = await this.gitOutput(["-C", scratch, "rev-parse", "HEAD"]);
      await this.git(["worktree", "remove", scratch]);
      return mergeSha;
    } catch (error) {
      if (error instanceof FactoryError) throw error;
      throw new FactoryError({
        code: "test_integration_failed",
        message: `Test integration failed; inspect the preserved worktree ${scratch}`,
        cause: error,
        details: { scratch },
      });
    }
  }

  async verifyAncestry(commitSha: string, branch: string): Promise<boolean> {
    try {
      await this.git(["merge-base", "--is-ancestor", commitSha, branch]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fetches one branch from a remote and refreshes its remote-tracking ref. GitHub-side
   * merges create commits the local repository has never seen, so the Core must fetch
   * before verifying ancestry or checking out the merged commit.
   */
  async fetchBranch(input: { branch: string; remote?: string }): Promise<string> {
    const remote = input.remote ?? "origin";
    for (const [kind, name] of [["remote", remote], ["branch", input.branch]] as const) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) || name.includes("..")) {
        throw new FactoryError({ code: "invalid_ref_name", message: `Invalid ${kind} name: ${name}` });
      }
    }
    try {
      await execFileAsync(
        "git",
        ["-C", this.repositoryPath, "fetch", "--no-tags", remote, `+refs/heads/${input.branch}:refs/remotes/${remote}/${input.branch}`],
        { cwd: this.repositoryPath, timeout: 120_000 },
      );
    } catch (error) {
      throw new FactoryError({
        code: "remote_fetch_failed",
        message: `Unable to fetch ${input.branch} from ${remote}`,
        retryable: true,
        outcome: "known",
        cause: error,
      });
    }
    return this.gitOutput(["-C", this.repositoryPath, "rev-parse", `refs/remotes/${remote}/${input.branch}`]);
  }

  /** True when the commit object exists in the local repository. */
  async hasCommit(commitSha: string): Promise<boolean> {
    if (!/^[a-f0-9]{40}$/.test(commitSha)) return false;
    try {
      await execFileAsync("git", ["-C", this.repositoryPath, "cat-file", "-e", `${commitSha}^{commit}`], { cwd: this.repositoryPath });
      return true;
    } catch {
      return false;
    }
  }

  /** Files tracked at a commit in a worktree, as repository-relative paths. */
  async listFiles(worktreePath: string, ref = "HEAD"): Promise<string[]> {
    const output = await this.gitOutput(["-C", resolve(worktreePath), "ls-tree", "-r", "--name-only", ref]);
    return output.split("\n").filter(Boolean);
  }

  /**
   * Discards uncommitted changes under the given repository-relative paths in a worktree:
   * tracked files are restored and untracked files are removed. Nothing else is touched.
   */
  async discardChanges(input: { worktreePath: string; paths: string[] }): Promise<void> {
    const path = resolve(input.worktreePath);
    if (input.paths.length === 0) return;
    for (const entry of input.paths) {
      if (isAbsolute(entry) || entry.split(/[\\/]/).includes("..")) {
        throw new FactoryError({ code: "invalid_discard_path", message: `Invalid path: ${entry}` });
      }
    }
    try {
      await this.git(["-C", path, "checkout", "--", ...input.paths]);
    } catch {
      // no tracked file under these paths was modified
    }
    try {
      await this.git(["-C", path, "clean", "-fd", "--", ...input.paths]);
    } catch {
      // no untracked file under these paths
    }
  }

  async currentHead(worktreePath: string): Promise<string> {
    return this.gitOutput(["-C", resolve(worktreePath), "rev-parse", "HEAD"]);
  }

  async currentBranch(worktreePath: string): Promise<string> {
    return this.gitOutput(["-C", resolve(worktreePath), "branch", "--show-current"]);
  }

  private async assertNotProtectedBranch(worktreePath: string): Promise<string> {
    const branch = await this.gitOutput(["-C", worktreePath, "branch", "--show-current"]);
    if (this.protectedBranches.has(branch)) {
      throw new FactoryError({ code: "protected_branch_write", message: `Direct writes to ${branch} are forbidden` });
    }
    return branch;
  }

  private assertFeatureBranch(branch: string): void {
    if (this.protectedBranches.has(branch)) {
      throw new FactoryError({ code: "protected_branch_write", message: `Cannot create a worktree on protected branch ${branch}` });
    }
  }

  private assertWorktreePath(path: string): string {
    const absolute = resolve(path);
    const rel = relative(this.worktreeRoot, absolute);
    if (!isAbsolute(absolute) || rel.startsWith("..") || rel === "") {
      throw new FactoryError({ code: "invalid_worktree_path", message: "Worktree path must be inside the configured worktree root" });
    }
    return absolute;
  }

  private assertSafeCommitPath(path: string): void {
    if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
      throw new FactoryError({ code: "invalid_commit_path", message: `Invalid commit path: ${path}` });
    }
    const basename = path.split(/[\\/]/).pop() ?? path;
    if (/^\.env(?:\.|$)/i.test(basename) || /\.(?:pem|key)$/i.test(basename) || /^id_rsa/i.test(basename)) {
      throw new FactoryError({ code: "secret_path_forbidden", message: `Refusing to stage a secret-bearing path: ${path}` });
    }
  }

  private async git(args: string[]): Promise<void> {
    try {
      await execFileAsync("git", args, { cwd: this.repositoryPath });
    } catch (error) {
      throw new FactoryError({ code: "git_command_failed", message: `Git command failed: git ${args.join(" ")}`, cause: error });
    }
  }

  private async gitOutput(args: string[]): Promise<string> {
    return (await this.gitOutputRaw(args)).trim();
  }

  private async gitOutputRaw(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync("git", args, { cwd: this.repositoryPath });
      return stdout;
    } catch (error) {
      throw new FactoryError({ code: "git_command_failed", message: `Git command failed: git ${args.join(" ")}`, cause: error });
    }
  }
}
