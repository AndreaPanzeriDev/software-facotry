import { FactoryError } from "../errors/factory-error.js";
import type { LocalConfig, Profile } from "../contracts/generated/local-config.js";
import type { RoleName } from "../contracts/generated/project-config.js";
import { assertRoleCapabilities } from "../agents/capabilities.js";
import { defaultProviderFactory } from "../agents/router.js";
import { ROUTABLE_ROLES } from "../config/defaults.js";
import type { CredentialReference } from "../config/load.js";

export type ProviderKind = Profile["provider"];

export interface ProviderBootstrapInput {
  provider: ProviderKind;
  model?: string;
  baseUrl?: string;
  credentialEnv?: string;
  mcpConfig?: string;
  browserProvider?: ProviderKind;
  browserModel?: string;
  browserBaseUrl?: string;
  browserCredentialEnv?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ProviderBootstrapResult {
  defaultProfile: string;
  profiles: Record<string, Profile>;
  roles: Record<string, { profile: string }>;
  credentials?: Record<string, CredentialReference>;
}

const DEFAULT_MODELS: Partial<Record<ProviderKind, string>> = {
  opencode: "deepseek-v4.1-flash",
  claude_code: "sonnet",
};

export function defaultModelForProvider(provider: ProviderKind): string | undefined {
  return DEFAULT_MODELS[provider];
}

function buildProfile(
  provider: ProviderKind,
  model: string | undefined,
  extra: { baseUrl?: string; credentialRef?: string; mcpConfig?: string },
): { profile: Profile; credentials: Record<string, CredentialReference> } {
  const resolvedModel = model?.trim() || DEFAULT_MODELS[provider];
  if (!resolvedModel) {
    throw new FactoryError({
      code: "onboard_model_required",
      message: `Provider ${provider} requires a model (--model)`,
      details: { provider },
    });
  }
  if (provider === "openrouter") {
    const credentialRef = extra.credentialRef ?? "openrouter";
    const options: Record<string, unknown> = {
      credential: credentialRef,
      ...(extra.baseUrl ? { base_url: extra.baseUrl } : {}),
    };
    return {
      profile: { provider, model: resolvedModel, options },
      credentials: { [credentialRef]: { type: "env", name: "" } },
    };
  }
  const options: Record<string, unknown> = {
    ...(provider === "claude_code" && extra.mcpConfig ? { mcp_config: extra.mcpConfig } : {}),
  };
  return {
    profile: { provider, model: resolvedModel, ...(Object.keys(options).length > 0 ? { options } : {}) },
    credentials: {},
  };
}

// Discovering descriptors is async by contract; keep the implementation clearly async.
async function rolesNotCovered(
  profile: Profile,
  env: NodeJS.ProcessEnv,
  credentials: Record<string, CredentialReference>,
): Promise<Array<{ role: RoleName; reason: string }>> {
  const provider = defaultProviderFactory({
    kind: profile.provider,
    model: profile.model,
    options: profile.options ?? {},
    env,
    credentials,
  });
  const descriptors = await provider.discoverModels();
  const descriptor = descriptors.find((entry) => entry.model === profile.model) ?? descriptors[0];
  if (!descriptor) {
    return ROUTABLE_ROLES.map((role) => ({ role, reason: "no model descriptor" }));
  }
  const uncovered: Array<{ role: RoleName; reason: string }> = [];
  for (const role of ROUTABLE_ROLES) {
    try {
      assertRoleCapabilities(role, descriptor, []);
    } catch (error) {
      uncovered.push({ role, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return uncovered;
}

/** Builds local profiles and project role assignments that satisfy role capability gates. */
export async function buildProviderProfiles(input: ProviderBootstrapInput): Promise<ProviderBootstrapResult> {
  const env = input.env ?? process.env;
  const credentialEnv = input.credentialEnv ?? "OPENROUTER_API_KEY";
  const main = buildProfile(input.provider, input.model, {
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    credentialRef: "openrouter",
    ...(input.mcpConfig ? { mcpConfig: input.mcpConfig } : {}),
  });
  if (input.provider === "openrouter") {
    main.credentials.openrouter = { type: "env", name: credentialEnv };
  }

  const credentials: Record<string, CredentialReference> = { ...main.credentials };
  const profiles: Record<string, Profile> = { local: main.profile };
  const roles: Record<string, { profile: string }> = {};

  const uncovered = await rolesNotCovered(main.profile, env, { ...credentials });
  if (uncovered.length > 0) {
    if (!input.browserProvider) {
      throw new FactoryError({
        code: "onboard_capability_unsatisfied",
        message: `Provider ${input.provider} lacks capabilities required for roles: ${uncovered.map((entry) => entry.role).join(", ")}. Provide --browser-provider (for example opencode) for those roles.`,
        details: { roles: uncovered },
      });
    }
    const browserEnvName = input.browserCredentialEnv ?? "OPENROUTER_API_KEY";
    const browser = buildProfile(input.browserProvider, input.browserModel, {
      ...(input.browserBaseUrl ? { baseUrl: input.browserBaseUrl } : {}),
      credentialRef: "browser",
    });
    if (input.browserProvider === "openrouter") {
      browser.credentials.browser = { type: "env", name: browserEnvName };
    }
    const browserStillMissing = await rolesNotCovered(browser.profile, env, { ...credentials, ...browser.credentials });
    const browserMissingRoles = new Set(browserStillMissing.map((entry) => entry.role));
    const notCovered = uncovered.filter((entry) => browserMissingRoles.has(entry.role));
    if (notCovered.length > 0) {
      throw new FactoryError({
        code: "onboard_capability_unsatisfied",
        message: `The browser profile does not cover roles: ${notCovered.map((entry) => entry.role).join(", ")}`,
        details: { roles: notCovered },
      });
    }
    profiles.browser = browser.profile;
    Object.assign(credentials, browser.credentials);
    for (const entry of uncovered) roles[entry.role] = { profile: "browser" };
  }

  return {
    defaultProfile: "local",
    profiles,
    roles,
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
  };
}
