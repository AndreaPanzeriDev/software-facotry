import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../src/contracts/generated/project-config.js";
import { createEnvironment } from "../src/environments/index.js";
import { FakeLauncher, FakeRunner, fakeFetch } from "./helpers/environments.js";

const headSha = "a".repeat(40);

function preview(overrides: Partial<ProjectConfig["preview"]> & { adapter: ProjectConfig["preview"]["adapter"]; config: Record<string, unknown> }): ProjectConfig["preview"] {
  return {
    reuse_running: true,
    start_if_needed: true,
    stop_policy: "only_owned",
    url: "http://127.0.0.1:4321",
    healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
    ...overrides,
  };
}

const input = { runId: "run-1", headSha, worktreePath: "/repo/.factory/worktrees/run-1", reuseRunning: true, startIfNeeded: true };

describe("environment registry", () => {
  it("rejects an unknown adapter and an invalid adapter configuration", async () => {
    await expect(createEnvironment(preview({ adapter: "nope" as ProjectConfig["preview"]["adapter"], config: {} })))
      .rejects.toMatchObject({ code: "environment_adapter_unknown" });
    await expect(createEnvironment(preview({ adapter: "existing_command", config: {} })))
      .rejects.toMatchObject({ code: "environment_config_invalid" });
    await expect(createEnvironment(preview({ adapter: "kubernetes", config: { namespace: "dev", up_command: ["apply", "-k", "."] } })))
      .rejects.toMatchObject({ code: "environment_config_invalid" });
  });

  it("keeps the manual adapter and requires no adapter configuration", async () => {
    const environment = await createEnvironment(preview({ adapter: "manual", config: {} }));
    expect(environment.manifest().id).toBe("manual");
    expect((await environment.validate()).status).toBe("healthy");
  });
});

describe("existing command environment", () => {
  it("reuses a running environment without starting or touching anything", async () => {
    const launcher = new FakeLauncher();
    const { impl, urls } = fakeFetch(() => 200);
    const environment = await createEnvironment(
      preview({ adapter: "existing_command", config: { command: ["pnpm", "dev"], reuse_instructions: ["use the dev proxy"] } }),
      { fetch: impl, launcher },
    );
    const handle = await environment.prepare(input);
    expect(handle.status).toBe("waiting_user");
    expect(handle.instructions.join("\n")).toContain("use the dev proxy");
    expect(handle.ownedProcesses).toEqual([]);
    expect(launcher.started).toHaveLength(0);
    expect(urls).toEqual(["http://127.0.0.1:4321/health"]);
  });

  it("starts an owned instance only when nothing is running and nothing is reused", async () => {
    const launcher = new FakeLauncher();
    const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
    const environment = await createEnvironment(
      preview({ adapter: "existing_command", config: { command: ["pnpm", "dev"], cwd: "apps/web", start_timeout_seconds: 5 } }),
      { fetch: impl, launcher },
    );
    const handle = await environment.prepare({ ...input, reuseRunning: false });
    expect(handle.status).toBe("ready");
    expect(launcher.started).toEqual([{ args: ["pnpm", "dev"], cwd: "/repo/.factory/worktrees/run-1/apps/web" }]);
    expect(handle.ownedProcesses).toEqual([{ type: "process", id: "1001" }]);
    await environment.cleanup(handle.previewId);
    expect(launcher.stopped).toEqual([1001]);
  });

  it("never starts anything when starting is not allowed", async () => {
    const launcher = new FakeLauncher();
    const { impl } = fakeFetch(() => 503);
    const environment = await createEnvironment(preview({ adapter: "existing_command", config: { command: ["pnpm", "dev"] } }), { fetch: impl, launcher });
    const handle = await environment.prepare({ ...input, startIfNeeded: false });
    expect(handle.status).toBe("waiting_user");
    expect(launcher.started).toHaveLength(0);
  });

  it("prepares once per run and HEAD", async () => {
    const launcher = new FakeLauncher();
    const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
    const environment = await createEnvironment(preview({ adapter: "existing_command", config: { command: ["pnpm", "dev"] } }), { fetch: impl, launcher });
    const first = await environment.prepare({ ...input, reuseRunning: false });
    const second = await environment.prepare({ ...input, reuseRunning: false });
    expect(second.previewId).toBe(first.previewId);
    expect(launcher.started).toHaveLength(1);
  });

  it("stops what it started when the preview never becomes healthy", async () => {
    const launcher = new FakeLauncher();
    const { impl } = fakeFetch(() => 503);
    const environment = await createEnvironment(
      preview({ adapter: "existing_command", config: { command: ["pnpm", "dev"], start_timeout_seconds: 1 } }),
      { fetch: impl, launcher },
    );
    await expect(environment.prepare({ ...input, reuseRunning: false })).rejects.toMatchObject({ code: "preview_start_failed" });
    expect(launcher.stopped).toEqual([1001]);
  });

  it("leaves owned processes running when the stop policy forbids stopping", async () => {
    const launcher = new FakeLauncher();
    const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
    const environment = await createEnvironment(
      preview({ adapter: "existing_command", stop_policy: "never", config: { command: ["pnpm", "dev"] } }),
      { fetch: impl, launcher },
    );
    const handle = await environment.prepare({ ...input, reuseRunning: false });
    await environment.cleanup(handle.previewId);
    expect(launcher.stopped).toEqual([]);
    await expect(environment.status(handle.previewId)).rejects.toMatchObject({ code: "preview_not_found" });
  });

  it("requires the healthcheck before a waiting preview can be confirmed", async () => {
    const launcher = new FakeLauncher();
    const { impl } = fakeFetch(() => 503);
    const environment = await createEnvironment(preview({ adapter: "existing_command", config: { command: ["pnpm", "dev"] } }), { fetch: impl, launcher });
    const handle = await environment.prepare({ ...input, startIfNeeded: false });
    await expect(environment.confirmReady(handle.previewId)).rejects.toMatchObject({ code: "preview_not_ready" });
  });

  it("uses the Storybook ready path when configured", async () => {
    const launcher = new FakeLauncher();
    const { impl, urls } = fakeFetch(() => 200);
    const environment = await createEnvironment(
      preview({ adapter: "storybook", config: { command: ["pnpm", "storybook"], ready_path: "/iframe.html" } }),
      { fetch: impl, launcher },
    );
    await environment.prepare(input);
    expect(urls).toEqual(["http://127.0.0.1:4321/iframe.html"]);
  });
});

describe("docker compose environment", () => {
  it("owns only a Compose project it created for the run", async () => {
    const runner = new FakeRunner();
    const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
    const environment = await createEnvironment(
      preview({ adapter: "docker_compose", config: { service: "web", compose_file: "docker-compose.yml", up_args: ["--build"] } }),
      { fetch: impl, runner },
    );
    const handle = await environment.prepare({ ...input, reuseRunning: false });
    expect(handle.status).toBe("ready");
    expect(runner.calls[0]).toEqual(["docker", "compose", "-f", "docker-compose.yml", "-p", "factory-run-1", "up", "-d", "--build", "web"]);
    expect(handle.ownedProcesses).toEqual([{ type: "compose_project", id: "factory-run-1" }]);
    await environment.cleanup(handle.previewId);
    expect(runner.calls[1]).toEqual(["docker", "compose", "-f", "docker-compose.yml", "-p", "factory-run-1", "down"]);
  });

  it("never starts or stops a shared Compose project", async () => {
    const runner = new FakeRunner();
    const { impl } = fakeFetch(() => 503);
    const environment = await createEnvironment(
      preview({ adapter: "docker_compose", config: { service: "web", project_name: "team-dev" } }),
      { fetch: impl, runner },
    );
    await expect(environment.prepare({ ...input, reuseRunning: false })).rejects.toMatchObject({ code: "environment_not_startable" });
    expect(runner.calls).toEqual([]);
  });
});

describe("kubernetes environment", () => {
  it("passes context and namespace explicitly and tears down only with a down command", async () => {
    const runner = new FakeRunner();
    const { impl } = fakeFetch((attempt) => (attempt === 1 ? 503 : 200));
    const environment = await createEnvironment(
      preview({ adapter: "kubernetes", config: { context: "kind-local", namespace: "preview", up_command: ["apply", "-k", "overlays/preview"], down_command: ["delete", "-k", "overlays/preview"] } }),
      { fetch: impl, runner },
    );
    const handle = await environment.prepare({ ...input, reuseRunning: false });
    expect(runner.calls[0]).toEqual(["kubectl", "--context", "kind-local", "--namespace", "preview", "apply", "-k", "overlays/preview"]);
    expect(handle.ownedProcesses).toEqual([{ type: "kubernetes", id: "kind-local/preview" }]);
    await environment.cleanup(handle.previewId);
    expect(runner.calls[1]).toEqual(["kubectl", "--context", "kind-local", "--namespace", "preview", "delete", "-k", "overlays/preview"]);

    const withoutDown = new FakeRunner();
    const second = await createEnvironment(
      preview({ adapter: "kubernetes", config: { context: "kind-local", namespace: "preview", up_command: ["apply", "-k", "overlays/preview"] } }),
      { fetch: impl, runner: withoutDown },
    );
    const other = await second.prepare({ ...input, runId: "run-2", reuseRunning: false });
    await second.cleanup(other.previewId);
    expect(withoutDown.calls).toHaveLength(1);
  });
});
