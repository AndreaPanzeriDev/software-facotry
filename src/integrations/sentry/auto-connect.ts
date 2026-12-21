import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveProjectConfiguration, type ResolvedProjectConfig } from "../../config/load.js";
import { FactoryError } from "../../errors/factory-error.js";
import type { SentryClient } from "./client.js";

export interface SentryDiscovery {
  status: "connected" | "needs_choice" | "unavailable";
  organizations: string[];
  projects: Record<string, string[]>;
  suggestion?: { organization: string; project: string };
  detail?: string;
}

const MAX_ORGANIZATIONS = 10;

/** Auto-connect: finds the organization and project a token can see, without asking the user. */
export async function discoverSentry(client: SentryClient): Promise<SentryDiscovery> {
  const health = await client.health();
  if (!health.ok) {
    return { status: "unavailable", organizations: [], projects: {}, detail: health.detail ?? "Sentry is unreachable" };
  }
  const organizations = (await client.listOrganizations()).map((entry) => entry.slug).slice(0, MAX_ORGANIZATIONS);
  if (organizations.length === 0) {
    return { status: "unavailable", organizations: [], projects: {}, detail: "The token sees no organization" };
  }
  const projects: Record<string, string[]> = {};
  for (const organization of organizations) {
    projects[organization] = (await client.listProjects(organization)).map((entry) => entry.slug);
  }
  if (organizations.length === 1 && projects[organizations[0]!]!.length === 1) {
    return {
      status: "connected",
      organizations,
      projects,
      suggestion: { organization: organizations[0]!, project: projects[organizations[0]!]![0]! },
    };
  }
  return { status: "needs_choice", organizations, projects };
}

export interface ConnectSentryInput {
  projectRoot: string;
  organization: string;
  project: string;
  host?: string;
  environment?: string;
  credentialRef?: string;
  tokenEnv?: string;
  intake?: {
    destination?: "triage" | "backlog" | "review_only";
    minEvents?: number;
    minUsers?: number;
  };
}

export interface ConnectSentryResult {
  projectPath: string;
  localPath: string;
  config: ResolvedProjectConfig;
}

async function readOptionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeAtomically(path: string, value: unknown): Promise<void> {
  await mkdir(resolve(path, ".."), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/**
 * Writes the Sentry integration into `.factory/project.json` and the credential
 * reference into `.factory/local.json`. The token itself is never written: only the
 * name of the environment variable that holds it.
 */
export async function connectSentry(input: ConnectSentryInput): Promise<ConnectSentryResult> {
  const projectPath = resolve(input.projectRoot, ".factory/project.json");
  const localPath = resolve(input.projectRoot, ".factory/local.json");
  const projectValue = await readOptionalJson(projectPath);
  if (projectValue === undefined) {
    throw new FactoryError({ code: "setup_required", message: "Run factory setup before connecting an integration" });
  }
  const localValue = (await readOptionalJson(localPath)) ?? { schema_version: 1 };
  const project = projectValue as Record<string, unknown>;
  const local = localValue as Record<string, unknown>;
  const credentialRef = input.credentialRef ?? "sentry";
  const tokenEnv = input.tokenEnv ?? "SENTRY_AUTH_TOKEN";

  const integrations = (project.integrations ?? {}) as Record<string, unknown>;
  integrations.sentry = {
    enabled: true,
    host: input.host ?? "https://sentry.io",
    organization: input.organization,
    project: input.project,
    environment: input.environment ?? "production",
    credential_ref: credentialRef,
    intake: {
      destination: input.intake?.destination ?? "triage",
      min_events: input.intake?.minEvents ?? 10,
      min_users: input.intake?.minUsers ?? 3,
    },
  };
  project.integrations = integrations;

  const credentials = (local.credentials ?? {}) as Record<string, unknown>;
  credentials[credentialRef] = { type: "env", name: tokenEnv };
  local.credentials = credentials;

  const resolved = await resolveProjectConfiguration(project, local, { projectRoot: input.projectRoot });
  await writeAtomically(projectPath, project);
  await writeAtomically(localPath, local);
  return { projectPath, localPath, config: resolved.config };
}
