import { FactoryError } from "../../errors/factory-error.js";

export interface SentryIssue {
  id: string;
  shortId: string;
  title: string;
  culprit: string;
  count: number;
  userCount: number;
  level: string;
  permalink: string;
}

export interface SentryClientOptions {
  token: string;
  host?: string;
  fetch?: typeof fetch;
}

const DEFAULT_HOST = "https://sentry.io";

function number(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Minimal read-only client of the Sentry Web API. It never writes to Sentry. */
export class SentryClient {
  constructor(private readonly options: SentryClientOptions) {}

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.request("/organizations/");
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async listOrganizations(): Promise<Array<{ slug: string; name: string }>> {
    const payload = await this.request("/organizations/");
    return toArray(payload).map((entry) => ({ slug: String(entry.slug ?? ""), name: String(entry.name ?? entry.slug ?? "") }))
      .filter((entry) => entry.slug !== "");
  }

  async listProjects(organization: string): Promise<Array<{ slug: string; name: string }>> {
    const payload = await this.request(`/projects/${encodeURIComponent(organization)}/`);
    return toArray(payload).map((entry) => ({ slug: String(entry.slug ?? ""), name: String(entry.name ?? entry.slug ?? "") }))
      .filter((entry) => entry.slug !== "");
  }

  async listIssues(input: {
    organization: string;
    project: string;
    environment?: string;
    query?: string;
    limit?: number;
  }): Promise<SentryIssue[]> {
    const query = new URLSearchParams();
    query.set("query", input.query ?? "is:unresolved");
    if (input.environment) query.set("environment", input.environment);
    query.set("limit", String(input.limit ?? 25));
    const payload = await this.request(
      `/projects/${encodeURIComponent(input.organization)}/${encodeURIComponent(input.project)}/issues/?${query.toString()}`,
    );
    return toArray(payload).map((entry) => ({
      id: String(entry.id ?? ""),
      shortId: String(entry.shortId ?? entry.id ?? ""),
      title: String(entry.title ?? ""),
      culprit: String(entry.culprit ?? ""),
      count: number(entry.count),
      userCount: number(entry.userCount),
      level: String(entry.level ?? "error"),
      permalink: String(entry.permalink ?? ""),
    })).filter((issue) => issue.id !== "");
  }

  private base(): string {
    return `${(this.options.host ?? DEFAULT_HOST).replace(/\/$/, "")}/api/0`;
  }

  private async request(path: string): Promise<unknown> {
    const response = await (this.options.fetch ?? fetch)(`${this.base()}${path}`, {
      headers: {
        authorization: `Bearer ${this.options.token}`,
        accept: "application/json",
      },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new FactoryError({
        code: response.status === 401 || response.status === 403 ? "sentry_unauthorized" : "sentry_request_failed",
        message: `Sentry request failed with HTTP ${response.status}`,
        details: { status: response.status, path, body: detail.slice(0, 1000) },
      });
    }
    return await response.json() as unknown;
  }
}

function toArray(payload: unknown): Array<Record<string, unknown>> {
  return Array.isArray(payload) ? payload.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null) : [];
}
