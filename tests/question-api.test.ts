import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { startUiServer } from "../src/ui/serve.js";
import { validateDashboard } from "../src/ui/index.js";
import { QUESTIONS_WIDGET_ROUTE } from "../src/ui/questions-widget.js";
import { QuestionService } from "../src/questions/index.js";
import { openCliContext, loadConfig, type CliRuntime } from "../src/cli/runtime.js";
import { runCli } from "../src/cli/app.js";
import { ProjectService } from "../src/projects/index.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import { createDatabaseHarness } from "./helpers/database.js";
import { createTestWorkspace } from "./helpers/workspace.js";

async function seedQuestionBatch(harness: Awaited<ReturnType<typeof createDatabaseHarness>>) {
  harness.workflow.dispatch("PREFLIGHT_PASSED", "run-1");
  const service = new QuestionService(harness.database, harness.workflow);
  const batch = service.createForRun(harness.workflow.getRun("run-1"), "analysis", [
    { question: "Which CSV delimiter?", recommended_answer: "Comma", options: ["Comma", "Semicolon"] },
  ], "Choose export format");
  harness.workflow.waitForInput("run-1", "analysis questions");
  return { service, batch };
}

describe("question Core API and guaranteed UI widget", () => {
  it("serves the open inbox, accepts answers once and injects the Core widget into any dashboard", async () => {
    const harness = await createDatabaseHarness();
    const workspace = await createTestWorkspace();
    const root = resolve(workspace.root, "ui");
    await mkdir(root, { recursive: true });
    await writeFile(resolve(root, "index.html"), "<!doctype html><html><body><h1>My custom theme</h1></body></html>");
    try {
      const { service, batch } = await seedQuestionBatch(harness);
      const running = await startUiServer(harness.database, {
        root,
        projectId: "project-1",
        actions: {
          answer: (runId, input) => {
            const current = service.repository.get(input.requestId);
            if (current.runId !== runId) throw new Error("wrong run");
            return service.submitAnswers({
              requestId: input.requestId,
              answers: input.answers,
              ...(input.actorId ? { actorId: input.actorId } : {}),
            });
          },
        },
      });
      try {
        const page = await fetch(`${running.url}/`);
        expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
        const html = await page.text();
        expect(html).toContain("My custom theme");
        expect(html).toContain("<factory-questions-panel></factory-questions-panel>");
        expect(html).toContain(QUESTIONS_WIDGET_ROUTE);

        const widget = await fetch(`${running.url}${QUESTIONS_WIDGET_ROUTE}`);
        expect(widget.status).toBe(200);
        expect(widget.headers.get("content-type")).toContain("javascript");
        expect(await widget.text()).toContain("customElements.define('factory-questions-panel'");

        const inbox = await (await fetch(`${running.url}/api/questions`)).json() as { canAnswer: boolean; questions: Array<{ id: string }> };
        expect(inbox.canAnswer).toBe(true);
        expect(inbox.questions.map((entry) => entry.id)).toEqual([batch.id]);

        const detail = await (await fetch(`${running.url}/api/runs/run-1`)).json() as { questions: Array<{ id: string }> };
        expect(detail.questions.map((entry) => entry.id)).toEqual([batch.id]);

        const invalid = await fetch(`${running.url}/api/runs/run-1/actions/answer`, {
          method: "POST",
          body: JSON.stringify({ requestId: batch.id, answers: [{ questionId: "q1", answer: "   " }] }),
        });
        expect(invalid.status).toBe(400);

        const valid = await fetch(`${running.url}/api/runs/run-1/actions/answer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId: batch.id,
            answers: [{ questionId: "q1", answer: "Semicolon" }],
            actorId: "browser-user",
          }),
        });
        expect(valid.status).toBe(200);
        expect(service.repository.get(batch.id)).toMatchObject({ status: "submitted", actorId: "browser-user" });

        const duplicate = await fetch(`${running.url}/api/runs/run-1/actions/answer`, {
          method: "POST",
          body: JSON.stringify({ requestId: batch.id, answers: [{ questionId: "q1", answer: "Comma" }] }),
        });
        expect(duplicate.status).toBe(409);
        expect((await (await fetch(`${running.url}/api/questions`)).json() as { questions: unknown[] }).questions).toHaveLength(0);
      } finally {
        await running.close();
      }
    } finally {
      await harness.cleanup();
      await workspace.cleanup();
    }
  });

  it("marks the widget read-only when actions are not exposed", async () => {
    const harness = await createDatabaseHarness();
    try {
      const { batch } = await seedQuestionBatch(harness);
      const running = await startUiServer(harness.database, { projectId: "project-1" });
      try {
        const inbox = await (await fetch(`${running.url}/api/questions`)).json() as { canAnswer: boolean };
        expect(inbox.canAnswer).toBe(false);
        const post = await fetch(`${running.url}/api/runs/run-1/actions/answer`, {
          method: "POST",
          body: JSON.stringify({ requestId: batch.id, answers: [{ questionId: "q1", answer: "Comma" }] }),
        });
        expect(post.status).toBe(501);
      } finally {
        await running.close();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it("allows dashboards to call the question endpoints", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = resolve(workspace.root, "ui");
      await mkdir(root, { recursive: true });
      await writeFile(resolve(root, "index.html"), "<!doctype html><main><factory-questions-panel></factory-questions-panel></main><script type=\"module\" src=\"app.js\"></script>");
      await writeFile(resolve(root, "app.js"), [
        "const inbox = await fetch('/api/questions');",
        "export async function answer(runId, body) { return fetch(`/api/runs/${runId}/actions/answer`, { method: 'POST', body: JSON.stringify(body) }); }",
        "export { inbox };",
      ].join("\n"));
      const report = await validateDashboard(root);
      expect(report.violations).toEqual([]);
      expect(report.endpoints).toEqual(expect.arrayContaining(["/api/questions", "/api/runs/{id}/actions/answer"]));
    } finally {
      await workspace.cleanup();
    }
  });
});

describe("UI server and Core lock coexistence", () => {
  it("lets a lock-free UI context coexist with a lock-holding worker context", async () => {
    const workspace = await createTestWorkspace();
    await writeProjectConfiguration(workspace.root, {
      id: "portal",
      name: "Portal",
      repository: "example-org/portal",
      githubProject: 1,
      verification: [{ command: "true" }],
    });
    const runtime: CliRuntime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdout: () => undefined,
      stderr: () => undefined,
    };
    const uiContext = await openCliContext(runtime, { lock: false });
    try {
      const workerContext = await openCliContext(runtime);
      try {
        // The worker holds the Core lock while the UI context keeps serving queries.
        const uiRows = uiContext.database.prepare("SELECT COUNT(*) AS count FROM runs").all();
        expect(uiRows).toHaveLength(1);
        await expect(openCliContext(runtime)).rejects.toMatchObject({ code: "factory_locked" });
      } finally {
        workerContext.database.close();
        await workerContext.release();
      }
      // Once the pass releases the lock, another command can proceed.
      const nextCommand = await openCliContext(runtime);
      nextCommand.database.close();
      await nextCommand.release();
    } finally {
      uiContext.database.close();
      await uiContext.release();
      await workspace.cleanup();
    }
  });
});

describe("question CLI commands", () => {
  it("lists and answers a batch from the CLI with --answer flags", async () => {
    const workspace = await createTestWorkspace();
    await writeProjectConfiguration(workspace.root, {
      id: "portal",
      name: "Portal",
      repository: "example-org/portal",
      githubProject: 1,
      verification: [{ command: "true" }],
    });
    const lines: string[] = [];
    const errors: string[] = [];
    const runtime: CliRuntime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdout: (line) => lines.push(line),
      stderr: (line) => errors.push(line),
    };
    try {
      const context = await openCliContext(runtime);
      const loaded = await loadConfig(runtime);
      new ProjectService(context.database).register({
        id: loaded.config.project.id,
        name: loaded.config.project.name,
        repositoryOwner: loaded.config.project.repository.owner,
        repositoryName: loaded.config.project.repository.name,
        repositoryRemote: loaded.config.project.repository.remote,
        githubProjectOwner: loaded.config.project.github_project.owner,
        githubProjectNumber: loaded.config.project.github_project.number,
        config: loaded.config,
        configHash: loaded.configHash,
      });
      context.repository.createWorkItem({
        id: "work-cli",
        projectId: "portal",
        githubIssueNumber: 77,
        title: "Task",
        body: "Task body",
        acceptanceCriteria: ["It works"],
      });
      context.repository.createRun({
        id: "run-cli",
        workItemId: "work-cli",
        projectId: "portal",
        baseBranch: "master",
        testBranch: "test",
        baseSha: "c".repeat(40),
        skillBundleVersion: "s",
        policyVersion: "p",
        configHash: "f".repeat(64),
      });
      context.workflow.dispatch("PREFLIGHT_PASSED", "run-cli");
      const service = new QuestionService(context.database, context.workflow);
      service.createForRun(context.workflow.getRun("run-cli"), "analysis", [{ question: "Comma?" }], "Choose");
      context.workflow.waitForInput("run-cli", "questions");
      context.database.close();
      await context.release();

      expect(await runCli(["questions"], runtime)).toBe(0);
      expect(JSON.parse(lines.at(-1)!).questions).toHaveLength(1);

      expect(await runCli(["answer", "--run", "run-cli", "--answer", "q1=Comma", "--save-only"], runtime)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ answered: true, runId: "run-cli", state: "waiting_input" });
      expect(await runCli(["questions"], runtime)).toBe(0);
      expect(JSON.parse(lines.at(-1)!).questions).toHaveLength(0);
      expect(errors).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });
});
