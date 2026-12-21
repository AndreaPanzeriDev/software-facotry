import { describe, expect, it } from "vitest";
import { ProviderRouter, defaultProviderFactory, resolveCredential, routingConfigFromProject } from "../src/agents/router.js";
import { ClaudeCodeProvider } from "../src/agents/claude-code-provider.js";
import { CodexProvider } from "../src/agents/codex-provider.js";
import { OpenCodeProvider } from "../src/agents/opencode-provider.js";
import { OpenRouterProvider } from "../src/agents/openrouter-provider.js";
import type { AgentProvider } from "../src/agents/provider.js";
import type { ProjectConfig } from "../src/contracts/generated/project-config.js";
import { DEFAULT_PROJECT_CONFIG } from "../src/config/defaults.js";

function projectConfig(roles: ProjectConfig["providers"]["roles"], defaultProfile = "balanced"): ProjectConfig {
  return {
    schema_version: 1,
    project: {
      id: "portal",
      name: "Portal",
      repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
      github_project: { owner: "example-org", number: 1 },
    },
    branches: { production: "master", test: "test", feature_prefix: "factory/" },
    test_integration: { mode: "pull_request", merge_method: "squash", auto_merge: true },
    verification: { commands: [{ id: "tests", command: "pnpm test", stages: ["test_verification", "master_pr"], timeout_seconds: 60 }] },
    preview: { ...DEFAULT_PROJECT_CONFIG.preview, config: {} },
    documentation: JSON.parse(JSON.stringify(DEFAULT_PROJECT_CONFIG.documentation)) as ProjectConfig["documentation"],
    providers: { default_profile: defaultProfile, roles },
    integrations: {},
    execution: DEFAULT_PROJECT_CONFIG.execution,
  } as unknown as ProjectConfig;
}

const profiles = {
  balanced: { provider: "opencode" as const, model: "kimi-k3.1-pro" },
  reviewer: { provider: "claude_code" as const, model: "sonnet" },
  cheap: { provider: "openrouter" as const, model: "qwen/qwen3", options: { credential: "openrouter" } },
};

describe("ProviderRouter", () => {
  it("routes every role to its profile and reuses one provider per profile", () => {
    const router = new ProviderRouter({ defaultProfile: "balanced", profiles, roles: { review: { profile: "reviewer" } } });
    expect(router.describe()).toHaveLength(15);
    const build = router.route("build");
    const qa = router.route("qa");
    expect(build).toMatchObject({ profile: "balanced", kind: "opencode", model: "kimi-k3.1-pro" });
    expect(router.route("review")).toMatchObject({ profile: "reviewer", kind: "claude_code", model: "sonnet" });
    expect(build.provider).toBeInstanceOf(OpenCodeProvider);
    expect(build.provider).toBe(qa.provider);
  });

  it("refuses a role that would run on the same provider as the role it must be independent from", () => {
    const router = new ProviderRouter({
      defaultProfile: "balanced",
      profiles,
      roles: { review: { profile: "balanced", independentFrom: ["build"] } },
    });
    expect(() => router.route("review")).toThrowError(expect.objectContaining({ code: "provider_independence_violation" }));

    const independent = new ProviderRouter({
      defaultProfile: "balanced",
      profiles,
      roles: { review: { profile: "reviewer", independentFrom: ["build"] } },
    });
    expect(independent.route("review").kind).toBe("claude_code");
  });

  it("fails loudly on an unknown profile and on an unknown provider kind", () => {
    const missing = new ProviderRouter({ defaultProfile: "missing", profiles, roles: {} });
    expect(() => missing.route("build")).toThrowError(expect.objectContaining({ code: "provider_profile_not_found" }));

    const unknownKind = new ProviderRouter({
      defaultProfile: "odd",
      profiles: { odd: { provider: "mystery" as unknown as "opencode", model: "x" } },
      roles: {},
    });
    expect(() => unknownKind.route("build")).toThrowError(expect.objectContaining({ code: "provider_unknown" }));
  });

  it("builds the routing configuration from a resolved project configuration", () => {
    const config = {
      ...projectConfig({ review: { profile: "reviewer", independent_from: ["build"] } }),
      provider_profiles: profiles,
    };
    const routing = routingConfigFromProject(config);
    expect(routing).toMatchObject({
      defaultProfile: "balanced",
      roles: { review: { profile: "reviewer", independentFrom: ["build"] } },
    });
    expect(routing.profiles.cheap?.provider).toBe("openrouter");
  });
});

describe("defaultProviderFactory", () => {
  const base = { env: {}, credentials: {}, options: {} };

  it("builds an adapter per provider kind", () => {
    expect(defaultProviderFactory({ ...base, kind: "opencode", model: "kimi" })).toBeInstanceOf(OpenCodeProvider);
    expect(defaultProviderFactory({ ...base, kind: "claude_code", model: "sonnet" })).toBeInstanceOf(ClaudeCodeProvider);
    expect(defaultProviderFactory({ ...base, kind: "codex", model: "gpt-5-codex" })).toBeInstanceOf(CodexProvider);
    expect(defaultProviderFactory({ ...base, kind: "openrouter", model: "qwen/qwen3" })).toBeInstanceOf(OpenRouterProvider);
  });

  it("resolves the credential for the adapter and refuses keychain credentials", () => {
    const provider = defaultProviderFactory({
      kind: "openrouter",
      model: "qwen/qwen3",
      options: { credential: "openrouter" },
      env: { OPENROUTER_API_KEY: "secret-value" },
      credentials: { openrouter: { type: "env", name: "OPENROUTER_API_KEY" } },
    }) as OpenRouterProvider;
    expect(provider.manifest().id).toBe("openrouter");
    expect(JSON.stringify(provider.manifest())).not.toContain("secret-value");
    expect(() => defaultProviderFactory({
      kind: "openrouter",
      model: "qwen/qwen3",
      options: { credential: "openrouter" },
      env: {},
      credentials: { openrouter: { type: "keychain", service: "factory", account: "openrouter" } },
    })).toThrowError(expect.objectContaining({ code: "credential_unsupported" }));
  });

  it("rejects malformed options instead of guessing", () => {
    expect(() => defaultProviderFactory({ ...base, kind: "claude_code", model: "sonnet", options: { bare: "yes" } }))
      .toThrowError(expect.objectContaining({ code: "provider_option_invalid" }));
    expect(() => defaultProviderFactory({ ...base, kind: "codex", model: "gpt", options: { sandbox: "yolo" } }))
      .toThrowError(expect.objectContaining({ code: "provider_option_invalid" }));
  });
});

describe("resolveCredential", () => {
  it("reads environment credentials and reports the ones it cannot read", () => {
    expect(resolveCredential("sentry", { sentry: { type: "env", name: "SENTRY_AUTH_TOKEN" } }, { SENTRY_AUTH_TOKEN: "t" })).toBe("t");
    expect(resolveCredential(undefined, {}, {})).toBeUndefined();
    expect(() => resolveCredential("missing", {}, {})).toThrowError(expect.objectContaining({ code: "credential_not_found" }));
    expect(() => resolveCredential("sentry", { sentry: { type: "env" } }, {}))
      .toThrowError(expect.objectContaining({ code: "credential_invalid" }));
  });
});

describe("router with an injected factory", () => {
  it("uses the injected factory and caches instances", () => {
    const created: string[] = [];
    const factory = (input: { model: string }): AgentProvider => {
      created.push(input.model);
      return {
        manifest: () => ({ id: "injected", version: "1.0.0", capabilities: {} }),
        discoverModels: async () => [],
        healthCheck: async () => ({ status: "healthy" as const, checks: [] }),
        execute: async () => { throw new Error("not used"); },
        cancel: async () => undefined,
      };
    };
    const router = new ProviderRouter(
      { defaultProfile: "balanced", profiles, roles: { review: { profile: "reviewer" } } },
      { factory },
    );
    router.route("build");
    router.route("qa");
    router.route("review");
    expect(created).toEqual(["kimi-k3.1-pro", "sonnet"]);
  });
});
