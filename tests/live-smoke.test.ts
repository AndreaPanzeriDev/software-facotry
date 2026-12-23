import { describe, expect, it } from "vitest";
import { githubSmokeReadiness, runLiveGitHubSmoke, runLiveProviderSmoke } from "../scripts/live-smoke.js";

describe("live smoke gates", () => {
  it("skips the real provider when explicitly not enabled", async () => {
    delete process.env.FACTORY_TEST_LIVE_PROVIDER;
    const result = await runLiveProviderSmoke();
    expect(result.status).toBe("skipped");
  });

  it("skips GitHub when explicitly not enabled", async () => {
    delete process.env.FACTORY_TEST_LIVE_GITHUB;
    delete process.env.FACTORY_TEST_REPOSITORY;
    const result = await githubSmokeReadiness();
    expect(result.status).toBe("skipped");
    expect((await runLiveGitHubSmoke()).status).toBe("skipped");
  });
});
