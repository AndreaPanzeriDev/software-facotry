import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { FactoryError } from "../errors/factory-error.js";
import type { EvidenceRef } from "../contracts/generated/evidence-ref.js";
import type { GitRepository } from "../git/git-repository.js";
import type { RunRepository } from "../persistence/runs.js";

/** Verification roles may run commands and write scratch files, never change the branch. */
export async function assertWorktreeUntouched(
  git: GitRepository,
  worktreePath: string,
  headSha: string,
  code: string,
): Promise<void> {
  const head = await git.currentHead(worktreePath);
  const changed = await git.changedPaths(worktreePath);
  if (head !== headSha || changed.length > 0) {
    throw new FactoryError({
      code,
      message: "A verification role modified the worktree; only the Core may change the branch",
      details: { expectedHead: headSha, actualHead: head, changedPaths: changed },
    });
  }
}

/** Records role artifacts as commit-bound evidence after checking they exist. */
export async function recordArtifacts(
  repository: RunRepository,
  input: { runId: string; headSha: string; artifacts: EvidenceRef[]; attemptId: string; privacyApproved: boolean },
): Promise<void> {
  for (const artifact of input.artifacts) {
    await assertArtifactExists(artifact.uri);
    const privacy = artifact.type === "screenshot" && artifact.privacy === "publishable" && !input.privacyApproved
      ? "review_required"
      : artifact.privacy;
    repository.recordEvidence({
      id: artifact.id,
      runId: input.runId,
      attemptId: input.attemptId,
      type: artifact.type,
      uri: artifact.uri,
      sha256: artifact.sha256,
      headSha: input.headSha,
      mediaType: artifact.media_type,
      privacy,
      metadata: artifact.metadata,
    });
  }
}

async function assertArtifactExists(uri: string): Promise<void> {
  let path: string | null = null;
  if (uri.startsWith("file://")) path = fileURLToPath(uri);
  else if (uri.startsWith("/")) path = uri;
  if (!path) return;
  try {
    await access(path);
  } catch (error) {
    throw new FactoryError({ code: "evidence_missing", message: `Evidence file does not exist: ${uri}`, cause: error });
  }
}
