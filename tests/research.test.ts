import { describe, expect, it } from "vitest";
import { ProjectAgentRunner, StubProvider } from "../src/agents/index.js";
import { WorkRepository } from "../src/persistence/work.js";
import { ResearchService } from "../src/research/research-service.js";
import { createDatabaseHarness, baseSha } from "./helpers/database.js";

function service(harness: Awaited<ReturnType<typeof createDatabaseHarness>>) {
  const work = new WorkRepository(harness.database);
  return new ResearchService(work, new ProjectAgentRunner(harness.database, "project-1"));
}

const resolved = {
  status: "resolved",
  intent: "Configure the SDK for this framework",
  sources: [{ url: "https://example.com/docs", type: "official_docs", version: "16", supports: ["how to install"] }],
  guidance: [{ instruction: "Install the SDK package", source_urls: ["https://example.com/docs"], caveats: [] }],
  unresolved: [],
};

describe("ResearchService", () => {
  it("returns source-linked guidance and records the research", async () => {
    const harness = await createDatabaseHarness();
    try {
      const research = service(harness);
      const result = await research.research({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        question: "How do I install the SDK?",
        provider: new StubProvider({ scenarios: { docs_research: { result: resolved } } }),
      });
      expect(result.status).toBe("resolved");
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM research_records").get()).toMatchObject({ count: 1 });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects guidance that cites an unrecorded source", async () => {
    const harness = await createDatabaseHarness();
    try {
      const research = service(harness);
      await expect(research.research({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        question: "How do I install the SDK?",
        provider: new StubProvider({
          scenarios: {
            docs_research: {
              result: {
                ...resolved,
                guidance: [{ instruction: "Install it", source_urls: ["https://example.com/not-recorded"], caveats: [] }],
              },
            },
          },
        }),
      })).rejects.toMatchObject({ code: "research_source_unrecorded" });
    } finally {
      await harness.cleanup();
    }
  });

  it("accepts a needs_user answer only with questions", async () => {
    const harness = await createDatabaseHarness();
    try {
      const research = service(harness);
      await expect(research.research({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        question: "How do I install the self-hosted SDK?",
        provider: new StubProvider({
          scenarios: { docs_research: { result: { status: "needs_user", intent: "install", sources: [], guidance: [], unresolved: [], questions: [] } } },
        }),
      })).rejects.toMatchObject({ code: "contract_validation_failed" });
      const result = await research.research({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        question: "How do I install the self-hosted SDK?",
        provider: new StubProvider({
          scenarios: { docs_research: { result: { status: "needs_user", intent: "install", sources: [], guidance: [], unresolved: ["no self-hosted docs"], questions: ["Which server version?"] } } },
        }),
      });
      expect(result.status).toBe("needs_user");
    } finally {
      await harness.cleanup();
    }
  });

  it("requires web capability for the research role", async () => {
    const harness = await createDatabaseHarness();
    try {
      const research = service(harness);
      await expect(research.research({
        projectId: "project-1",
        baseSha,
        workspacePath: harness.workspace.root,
        question: "How do I install the SDK?",
        provider: new StubProvider({ capabilities: { webSearch: false, webFetch: false }, scenarios: { docs_research: { result: resolved } } }),
      })).rejects.toMatchObject({ code: "provider_capability_missing" });
    } finally {
      await harness.cleanup();
    }
  });
});
