import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCoreServer, CORE_API_ENDPOINTS, type CoreApiActions } from "../src/api/index.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

describe("Core API", () => {
  let harness: DatabaseHarness;
  let workspace: TestWorkspace;
  let server: Server;
  let baseUrl: string;
  const calls: string[] = [];
  const actions: CoreApiActions = {
    approveLocal: (runId, actorId) => {
      calls.push(`approve:${runId}:${actorId}`);
      return { approved: true };
    },
    pause: (runId) => {
      calls.push(`pause:${runId}`);
      return { paused: true };
    },
  };

  beforeAll(async () => {
    harness = await createDatabaseHarness();
    workspace = await createTestWorkspace();
    const ui = resolve(workspace.root, "ui");
    await mkdir(ui, { recursive: true });
    await writeFile(resolve(ui, "index.html"), "<!doctype html><title>Dashboard</title>");
    await writeFile(resolve(ui, "app.js"), "console.log('dashboard')");
    server = createCoreServer({ database: harness.database, projectId: "project-1", actions, staticRoot: ui });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await harness.cleanup();
    await workspace.cleanup();
  });

  it("serves health, projects, runs and statistics", async () => {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    expect(health).toMatchObject({ status: "ok", endpoints: CORE_API_ENDPOINTS });

    const projects = await (await fetch(`${baseUrl}/api/projects`)).json();
    expect(projects.projects).toEqual([expect.objectContaining({ id: "project-1" })]);

    const runs = await (await fetch(`${baseUrl}/api/runs`)).json();
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({ id: "run-1", state: "preflight", projectId: "project-1" });

    const detail = await (await fetch(`${baseUrl}/api/runs/run-1`)).json();
    expect(detail.run.id).toBe("run-1");
    expect(detail.events.length).toBeGreaterThan(0);
    expect((await fetch(`${baseUrl}/api/runs/missing`)).status).toBe(404);

    const stats = await (await fetch(`${baseUrl}/api/stats`)).json();
    expect(stats).toMatchObject({ projectId: "project-1", runs: { total: 1 } });
  });

  it("runs only the exposed actions and validates their input", async () => {
    const approve = await fetch(`${baseUrl}/api/runs/run-1/actions/approve-local`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorId: "user-1" }),
    });
    expect(approve.status).toBe(200);
    expect(calls).toEqual(["approve:run-1:user-1"]);

    const missingActor = await fetch(`${baseUrl}/api/runs/run-1/actions/approve-local`, { method: "POST", body: "{}" });
    expect(missingActor.status).toBe(400);

    expect((await fetch(`${baseUrl}/api/runs/run-1/actions/resume`, { method: "POST", body: "{}" })).status).toBe(501);
    expect((await fetch(`${baseUrl}/api/runs/missing/actions/pause`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/runs/run-1/actions/approve-local`, { method: "GET" })).status).toBe(404);
  });

  it("hosts the generated dashboard with a strict policy and refuses traversal", async () => {
    const index = await fetch(`${baseUrl}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await index.text()).toContain("Dashboard");
    expect((await fetch(`${baseUrl}/ui/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${baseUrl}/ui/missing.js`)).status).toBe(404);
    const traversal = await fetch(`${baseUrl}/ui/..%2f..%2fetc%2fpasswd`);
    expect([403, 404]).toContain(traversal.status);
  });
});
