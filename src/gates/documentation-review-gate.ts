import type { RunRepository } from "../persistence/runs.js";
import type { DocumentationAssessment, DocumentationVerifier } from "./documentation.js";

/**
 * Documentation gate for the production pull request: it accepts the HEAD only when
 * the documentation lane recorded an approved review at that exact commit. If no
 * review evidence exists (for instance a project without the documentation roles),
 * the fallback verifier decides.
 */
export class DocumentationReviewGate implements DocumentationVerifier {
  constructor(
    private readonly repository: RunRepository,
    private readonly fallback: DocumentationVerifier,
  ) {}

  async assess(runId: string, headSha: string): Promise<DocumentationAssessment> {
    const evidence = this.repository.getEvidence(`evidence-docs-review-${runId}-${headSha.slice(0, 12)}`);
    const verdict = evidence?.metadata && typeof evidence.metadata === "object"
      ? (evidence.metadata as { verdict?: unknown }).verdict
      : undefined;
    if (evidence?.type === "report" && evidence.headSha === headSha && verdict === "approved") {
      return { user: true, technical: true, visualEvidence: "present" };
    }
    return this.fallback.assess(runId, headSha);
  }
}
