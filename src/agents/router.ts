import { FactoryError } from "../errors/factory-error.js";
import type { RoleName } from "../contracts/generated/project-config.js";
import type { Profile } from "../contracts/generated/local-config.js";
import { ROUTABLE_ROLES } from "../config/defaults.js";
import type { CredentialReference, ResolvedProjectConfig } from "../config/load.js";
import type { AgentProvider, ModelDescriptor } from "./provider.js";
import { ClaudeCodeProvider } from "./claude-code-provider.js";
import { CodexProvider } from "./codex-provider.js";
import { OpenCodeProvider } from "./opencode-provider.js";
import { OpenRouterProvider } from "./openrouter-provider.js";

export type ProviderKind = Profile["provider"];

export interface ProviderFactoryInput {
  kind: ProviderKind;
  model: string;
  options: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  credentials: Record<string, CredentialReference>;
  fetch?: typeof fetch;
}

export type ProviderFactory = (input: ProviderFactoryInput) => AgentProvider;

export interface RoleRouting {
  profile?: string;
  independentFrom?: RoleName[];
}

export interface RoutingConfig {
  defaultProfile: string;
  profiles: Record<string, Profile>;
  roles: Partial<Record<RoleName, RoleRouting>>;
}

export interface Route {
  role: RoleName;
  profile: string;
  kind: ProviderKind;
  model: string;
  provider: AgentProvider;
}

/** Reads the routing section of a resolved project configuration. */
export function routingConfigFromProject(config: ResolvedProjectConfig): RoutingConfig {
  const roles: Partial<Record<RoleName, RoleRouting>> = {};
  for (const [role, value] of Object.entries(config.providers.roles)) {
    if (!value) continue;
    roles[role as RoleName] = {
      profile: value.profile,
      ...(value.independent_from ? { independentFrom: value.independent_from } : {}),
    };
  }
  return {
    defaultProfile: config.providers.default_profile,
    profiles: structuredClone(config.provider_profiles ?? {}),
    roles,
  };
}

function optionString(options: Record<string, unknown>, name: string): string | undefined {
  const value = options[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new FactoryError({ code: "provider_option_invalid", message: `Provider option ${name} must be a string`, details: { name } });
  }
  return value;
}

const CAPABILITY_FLAGS = ["structuredOutput", "toolUse", "shell", "repositoryEditing", "browser", "streaming", "webSearch", "webFetch"] as const;

function optionCapabilities(options: Record<string, unknown>, name: string): Partial<ModelDescriptor["capabilities"]> | undefined {
  const value = options[name];
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new FactoryError({ code: "provider_option_invalid", message: `Provider option ${name} must be an object`, details: { name } });
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "reasoning") {
      if (!["low", "medium", "high"].includes(String(entry))) {
        throw new FactoryError({ code: "provider_option_invalid", message: "reasoning capability must be low, medium or high", details: { key } });
      }
      output[key] = entry;
    } else if ((CAPABILITY_FLAGS as readonly string[]).includes(key)) {
      if (typeof entry !== "boolean") {
        throw new FactoryError({ code: "provider_option_invalid", message: `Capability ${key} must be a boolean`, details: { key } });
      }
      output[key] = entry;
    } else {
      throw new FactoryError({ code: "provider_option_invalid", message: `Unknown capability option: ${key}`, details: { key } });
    }
  }
  return output as Partial<ModelDescriptor["capabilities"]>;
}

function optionBoolean(options: Record<string, unknown>, name: string): boolean | undefined {
  const value = options[name];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new FactoryError({ code: "provider_option_invalid", message: `Provider option ${name} must be a boolean`, details: { name } });
  }
  return value;
}

function optionStrings(options: Record<string, unknown>, name: string): string[] | undefined {
  const value = options[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new FactoryError({ code: "provider_option_invalid", message: `Provider option ${name} must be a list of strings`, details: { name } });
  }
  return value as string[];
}

/** Resolves a credential reference. Only environment credentials are readable by the Core today. */
export function resolveCredential(
  reference: string | undefined,
  credentials: Record<string, CredentialReference>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!reference) return undefined;
  const credential = credentials[reference];
  if (!credential) {
    throw new FactoryError({ code: "credential_not_found", message: `Unknown credential reference: ${reference}` });
  }
  if (credential.type === "env") {
    if (!credential.name) throw new FactoryError({ code: "credential_invalid", message: `Credential ${reference} has no variable name` });
    return env[credential.name];
  }
  throw new FactoryError({
    code: "credential_unsupported",
    message: `Credential ${reference} uses the keychain, which the Core does not read yet`,
    details: { reference, type: credential.type },
  });
}

/** Builds the adapter of a profile. The model never sees a credential: it stays in the Core. */
export const defaultProviderFactory: ProviderFactory = (input) => {
  const { kind, model, options } = input;
  switch (kind) {
    case "opencode": {
      const agent = optionString(options, "agent");
      const capabilities = optionCapabilities(options, "capabilities");
      return new OpenCodeProvider({
        model,
        ...(agent ? { agent } : {}),
        ...(capabilities ? { capabilities } : {}),
      });
    }
    case "claude_code": {
      const mcpConfig = optionString(options, "mcp_config");
      const mcpTools = optionStrings(options, "mcp_tools");
      const bare = optionBoolean(options, "bare");
      return new ClaudeCodeProvider({
        model,
        ...(mcpConfig ? { mcpConfig } : {}),
        ...(mcpTools ? { mcpTools } : {}),
        ...(bare === undefined ? {} : { bare }),
      });
    }
    case "codex": {
      const sandbox = optionString(options, "sandbox");
      if (sandbox && !["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
        throw new FactoryError({ code: "provider_option_invalid", message: `Unknown codex sandbox: ${sandbox}` });
      }
      return new CodexProvider({
        model,
        ...(sandbox ? { sandbox: sandbox as "read-only" | "workspace-write" | "danger-full-access" } : {}),
      });
    }
    case "openrouter": {
      const apiKey = resolveCredential(optionString(options, "credential"), input.credentials, input.env);
      const baseUrl = optionString(options, "base_url");
      return new OpenRouterProvider({
        model,
        ...(apiKey ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(input.fetch ? { fetch: input.fetch } : {}),
      });
    }
    default:
      throw new FactoryError({ code: "provider_unknown", message: `Unknown provider: ${String(kind)}` });
  }
};

/**
 * Chooses the provider and model of every role from explicit profiles. A role that
 * declares independence from another role is refused when both would run on the
 * same provider, so a reviewer can never be the agent that produced the work.
 */
export class ProviderRouter {
  private readonly instances = new Map<string, AgentProvider>();

  constructor(
    private readonly config: RoutingConfig,
    private readonly options: {
      factory?: ProviderFactory;
      env?: NodeJS.ProcessEnv;
      credentials?: Record<string, CredentialReference>;
      fetch?: typeof fetch;
    } = {},
  ) {}

  profileFor(role: RoleName): string {
    return this.config.roles[role]?.profile ?? this.config.defaultProfile;
  }

  definitionFor(role: RoleName): { profile: string; definition: Profile } {
    const profile = this.profileFor(role);
    const definition = this.config.profiles[profile];
    if (!definition) {
      throw new FactoryError({
        code: "provider_profile_not_found",
        message: `Role ${role} is routed to an undefined profile: ${profile}`,
        details: { role, profile, known: Object.keys(this.config.profiles) },
      });
    }
    return { profile, definition };
  }

  route(role: RoleName): Route {
    const { profile, definition } = this.definitionFor(role);
    for (const other of this.config.roles[role]?.independentFrom ?? []) {
      const dependency = this.definitionFor(other);
      if (dependency.definition.provider === definition.provider) {
        throw new FactoryError({
          code: "provider_independence_violation",
          message: `${role} must be independent from ${other}, but both use ${definition.provider}`,
          details: { role, other, provider: definition.provider, profile, otherProfile: dependency.profile },
        });
      }
    }
    return {
      role,
      profile,
      kind: definition.provider,
      model: definition.model,
      provider: this.instance(profile, definition),
    };
  }

  /** Routing of every role, without running any health check. */
  describe(): Array<{ role: RoleName; profile: string; provider: ProviderKind; model: string; independentFrom: RoleName[] }> {
    return ROUTABLE_ROLES.map((role) => {
      const { profile, definition } = this.definitionFor(role);
      return {
        role,
        profile,
        provider: definition.provider,
        model: definition.model,
        independentFrom: this.config.roles[role]?.independentFrom ?? [],
      };
    });
  }

  private instance(profile: string, definition: Profile): AgentProvider {
    const cached = this.instances.get(profile);
    if (cached) return cached;
    const factory = this.options.factory ?? defaultProviderFactory;
    const provider = factory({
      kind: definition.provider,
      model: definition.model,
      options: definition.options ?? {},
      env: this.options.env ?? process.env,
      credentials: this.options.credentials ?? {},
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    });
    this.instances.set(profile, provider);
    return provider;
  }
}
