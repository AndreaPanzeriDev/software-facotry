export interface DocumentationAssessment {
  user: boolean;
  technical: boolean;
  visualEvidence: "present" | "not_applicable" | "missing";
  reason?: string;
}

export interface DocumentationVerifier {
  assess(runId: string, headSha: string): Promise<DocumentationAssessment>;
}

export class StubDocumentationVerifier implements DocumentationVerifier {
  constructor(private readonly assessment: DocumentationAssessment) {}

  async assess(_runId: string, _headSha: string): Promise<DocumentationAssessment> {
    return this.assessment;
  }
}
