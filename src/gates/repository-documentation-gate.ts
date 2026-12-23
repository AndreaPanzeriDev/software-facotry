import type { DocumentationVerifier } from "./documentation.js";
import type { GitRepository } from "../git/git-repository.js";

export interface DocumentationGatePaths {
  user: string;
  technical: string;
  assets: string;
}

function under(prefix: string, file: string): boolean {
  return file.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

/**
 * Fail-closed documentation check over the tracked files at the run HEAD.
 * It is the placeholder gate until the documentation roles exist: the PR cannot
 * be opened unless both manuals are present in the repository.
 */
export class RepositoryDocumentationGate implements DocumentationVerifier {
  constructor(
    private readonly git: GitRepository,
    private readonly paths: DocumentationGatePaths,
  ) {}

  async assess(runId: string, headSha: string): Promise<{ user: boolean; technical: boolean; visualEvidence: "present" | "not_applicable" | "missing"; reason?: string }> {
    const files = await this.git.listFiles(this.git.worktreePathFor(runId), headSha);
    const user = files.some((file) => under(this.paths.user, file) && file.endsWith(".md"));
    const technical = files.some((file) => under(this.paths.technical, file) && file.endsWith(".md"));
    const images = files.some((file) => under(this.paths.assets, file) && /\.(png|jpe?g|webp|svg)$/i.test(file));
    return {
      user,
      technical,
      visualEvidence: images ? "present" : "not_applicable",
      ...(user && technical ? {} : { reason: "user and technical documentation must exist at the run HEAD" }),
    };
  }
}
