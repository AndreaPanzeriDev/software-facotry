import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import {
  SentryClient,
  SentryIntakeService,
  connectSentry,
  discoverSentry,
  draftFromIssue,
  planSentryIntake,
  type SentryIssue,
} from "../src/integrations/sentry/index.js";
import { WorkRepository } from "../src/persistence/work.js";
import { createDatabaseHarness } from "./helpers/database.js";
import { createTestWorkspace } from "./helpers/workspace.js";

interface Recorded {
  url: string;
  authorization: string | undefined;
}

function sentryFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const requests: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
    const path = Object.keys(routes).find((candidate) => url.endsWith(candidate));
    if (!path) return new Response("not found", { status: 404 });
    const route = routes[path]!;
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

const issue = (overrides: Partial<SentryIssue> = {}): SentryIssue => ({
  id: "1",
  shortId: "PORTAL-1A",
  title: "TypeError: cannot read properties of undefined",
  culprit: "app/orders/page.tsx",
  count: 120,
  userCount: 12,
  level: "error",
  permalink: "https://sentry.io/organizations/example-org/issues/1/",
  ...overrides,
});

const answers = {
  id: "portal",
  name: "Customer Portal",
  repository: "example-org/portal",
  githubProject: 12,
  verification: [{ command: "pnpm test" }],
};

describe("SentryClient", () => {
  it("reads organizations, projects and issues with the token", async () => {
    const { requests, fetchImpl } = sentryFetch({
      "/api/0/organizations/": { body: [{ slug: "example-org", name: "Example" }] },
      "/api/0/projects/example-org/": { body: [{ slug: "portal", name: "Portal" }] },
      "/api/0/projects/example-org/portal/issues/?query=is%3Aunresolved&environment=production&limit=25": {
        body: [{ id: "1", shortId: "PORTAL-1A", title: "Boom", culprit: "app", count: "12", userCount: "3", level: "error", permalink: "https://sentry.io/x" }],
      },
    });
    const client = new SentryClient({ token: "sntrys-token", fetch: fetchImpl });

    expect(await client.listOrganizations()).toEqual([{ slug: "example-org", name: "Example" }]);
    expect(await client.listProjects("example-org")).toEqual([{ slug: "portal", name: "Portal" }]);
    const issues = await client.listIssues({ organization: "example-org", project: "portal", environment: "production" });
    expect(issues).toEqual([expect.objectContaining({ shortId: "PORTAL-1A", count: 12, userCount: 3 })]);
    expect(requests.every((request) => request.authorization === "Bearer sntrys-token")).toBe(true);
  });

  it("distinguishes an unauthorized token from a failed request", async () => {
    const unauthorized = new SentryClient({ token: "bad", fetch: sentryFetch({ "/api/0/organizations/": { status: 401, body: {} } }).fetchImpl });
    await expect(unauthorized.listOrganizations()).rejects.toMatchObject({ code: "sentry_unauthorized" });
    expect(await unauthorized.health()).toMatchObject({ ok: false });

    const broken = new SentryClient({ token: "ok", fetch: sentryFetch({ "/api/0/organizations/": { status: 500, body: {} } }).fetchImpl });
    await expect(broken.listOrganizations()).rejects.toMatchObject({ code: "sentry_request_failed" });
  });
});

describe("discoverSentry", () => {
  it("connects automatically when the token sees exactly one organization and project", async () => {
    const { fetchImpl } = sentryFetch({
      "/api/0/organizations/": { body: [{ slug: "example-org" }] },
      "/api/0/projects/example-org/": { body: [{ slug: "portal" }] },
    });
    const discovery = await discoverSentry(new SentryClient({ token: "t", fetch: fetchImpl }));
    expect(discovery).toMatchObject({ status: "connected", suggestion: { organization: "example-org", project: "portal" } });
  });

  it("asks for a choice when the token is ambiguous and reports an unreachable Sentry", async () => {
    const ambiguous = sentryFetch({
      "/api/0/organizations/": { body: [{ slug: "one" }, { slug: "two" }] },
      "/api/0/projects/one/": { body: [{ slug: "a" }] },
      "/api/0/projects/two/": { body: [{ slug: "b" }] },
    });
    expect(await discoverSentry(new SentryClient({ token: "t", fetch: ambiguous.fetchImpl }))).toMatchObject({
      status: "needs_choice",
      organizations: ["one", "two"],
      projects: { one: ["a"], two: ["b"] },
    });

    const unreachable = sentryFetch({ "/api/0/organizations/": { status: 403, body: {} } });
    expect(await discoverSentry(new SentryClient({ token: "t", fetch: unreachable.fetchImpl }))).toMatchObject({ status: "unavailable" });
  });
});

describe("connectSentry", () => {
  it("writes the integration and the credential reference, never the token", async () => {
    const workspace = await createTestWorkspace();
    try {
      await writeProjectConfiguration(workspace.root, answers);
      const result = await connectSentry({
        projectRoot: workspace.root,
        organization: "example-org",
        project: "portal",
        environment: "production",
        tokenEnv: "SENTRY_AUTH_TOKEN",
      });

      const project = JSON.parse(await readFile(result.projectPath, "utf8")) as { integrations: { sentry: Record<string, unknown> } };
      expect(project.integrations.sentry).toMatchObject({
        enabled: true,
        organization: "example-org",
        project: "portal",
        environment: "production",
        credential_ref: "sentry",
        intake: { destination: "triage", min_events: 10, min_users: 3 },
      });
      const local = JSON.parse(await readFile(result.localPath, "utf8")) as { credentials: Record<string, unknown> };
      expect(local.credentials.sentry).toEqual({ type: "env", name: "SENTRY_AUTH_TOKEN" });
      expect(result.config.integrations.sentry?.enabled).toBe(true);
      expect(await readFile(result.projectPath, "utf8")).not.toContain("sntrys");
    } finally {
      await workspace.cleanup();
    }
  });

  it("requires an existing project configuration", async () => {
    const workspace = await createTestWorkspace();
    try {
      await expect(connectSentry({ projectRoot: workspace.root, organization: "o", project: "p" }))
        .rejects.toMatchObject({ code: "setup_required" });
    } finally {
      await workspace.cleanup();
    }
  });
});

describe("Sentry intake", () => {
  const policy = { destination: "triage" as const, min_events: 10, min_users: 3 };

  it("keeps only the issues that pass the policy and explains the others", () => {
    const decisions = planSentryIntake([
      issue(),
      issue({ id: "2", shortId: "PORTAL-2", count: 4 }),
      issue({ id: "3", shortId: "PORTAL-3", userCount: 1 }),
    ], policy);
    expect(decisions.map((decision) => decision.eligible)).toEqual([true, false, false]);
    expect(decisions[1]!.reason).toContain("only 4 events");
    expect(decisions[2]!.reason).toContain("only 1 users");
  });

  it("creates draft work items, never authorizes them and never duplicates one", async () => {
    const database = await createDatabaseHarness();
    try {
      const work = new WorkRepository(database.database);
      const service = new SentryIntakeService(work);
      const first = service.import({ projectId: "project-1", issues: [issue(), issue({ id: "2", shortId: "PORTAL-2", count: 1 })], policy });

      expect(first.created).toHaveLength(1);
      expect(first.created[0]).toMatchObject({ id: "sentry-portal-1a", kind: "bug", githubIssueNumber: null, readyAuthorizedAt: null });
      expect(first.created[0]!.body).toContain("https://sentry.io/organizations/example-org/issues/1/");
      expect(first.skipped).toHaveLength(1);

      const second = service.import({ projectId: "project-1", issues: [issue()], policy });
      expect(second.created).toHaveLength(0);
      expect(second.skipped[0]!.issue.shortId).toBe("PORTAL-1A");

      const reviewOnly = service.import({ projectId: "project-1", issues: [issue({ id: "9", shortId: "PORTAL-9" })], policy: { ...policy, destination: "review_only" } });
      expect(reviewOnly.created).toHaveLength(0);
    } finally {
      await database.cleanup();
    }
  });

  it("builds a readable draft from an issue", () => {
    expect(draftFromIssue(issue())).toMatchObject({
      id: "sentry-portal-1a",
      acceptanceCriteria: [expect.stringContaining("no longer occurs"), expect.stringContaining("regression test")],
    });
  });
});

describe("factory sentry commands", () => {
  async function prepared(routes: Record<string, { status?: number; body: unknown }>, token = "sntrys-token") {
    const workspace = await createTestWorkspace();
    await writeProjectConfiguration(workspace.root, answers);
    const output: string[] = [];
    const errors: string[] = [];
    const { fetchImpl } = sentryFetch(routes);
    const runtime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome, ...(token ? { SENTRY_AUTH_TOKEN: token } : {}) },
      stdout: (line: string) => output.push(line),
      stderr: (line: string) => errors.push(line),
      fetch: fetchImpl,
    };
    return { workspace, runtime, output, errors };
  }

  const issuesRoute = {
    "/api/0/organizations/": { body: [{ slug: "example-org" }] },
    "/api/0/projects/example-org/": { body: [{ slug: "portal" }] },
  };

  it("auto-connects and imports eligible issues as drafts", async () => {
    const { workspace, runtime, output } = await prepared({
      ...issuesRoute,
      "/api/0/projects/example-org/portal/issues/?query=is%3Aunresolved&environment=production&limit=25": {
        body: [
          { id: "1", shortId: "PORTAL-1A", title: "Boom", culprit: "app", count: 120, userCount: 12, level: "error", permalink: "https://sentry.io/x" },
          { id: "2", shortId: "PORTAL-2B", title: "Rare", culprit: "app", count: 1, userCount: 1, level: "warning", permalink: "https://sentry.io/y" },
        ],
      },
    });
    try {
      expect(await runCli(["sentry", "connect"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!)).toMatchObject({ status: "connected", organization: "example-org", project: "portal" });

      expect(await runCli(["sentry", "issues"], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!)).toMatchObject({
        read: 2,
        created: [{ id: "sentry-portal-1a", title: "Boom" }],
        skipped: [{ shortId: "PORTAL-2B" }],
      });
    } finally {
      await workspace.cleanup();
    }
  });

  it("refuses to guess when the token is ambiguous or missing", async () => {
    const ambiguous = await prepared({
      "/api/0/organizations/": { body: [{ slug: "one" }, { slug: "two" }] },
      "/api/0/projects/one/": { body: [{ slug: "a" }] },
      "/api/0/projects/two/": { body: [{ slug: "b" }] },
    });
    try {
      expect(await runCli(["sentry", "connect"], ambiguous.runtime)).toBe(1);
      expect(JSON.parse(ambiguous.errors.at(-1)!).error).toBe("sentry_choice_required");

      expect(await runCli(["sentry", "issues"], ambiguous.runtime)).toBe(1);
      expect(JSON.parse(ambiguous.errors.at(-1)!).error).toBe("sentry_not_connected");
    } finally {
      await ambiguous.workspace.cleanup();
    }

    const withoutToken = await prepared(issuesRoute, "");
    try {
      expect(await runCli(["sentry", "connect"], withoutToken.runtime)).toBe(1);
      expect(JSON.parse(withoutToken.errors.at(-1)!).error).toBe("sentry_credential_missing");
    } finally {
      await withoutToken.workspace.cleanup();
    }
  });
});
