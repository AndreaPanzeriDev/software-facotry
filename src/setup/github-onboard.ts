import { FactoryError } from "../errors/factory-error.js";
import { PROJECT_STATUS, PROJECT_STATUS_ALIASES, PROJECT_STATUS_OPTIONS } from "../projects/project-status.js";
import type { CommandRunner } from "./command-runner.js";

export async function ghAuthScopes(runner: CommandRunner): Promise<{ loggedIn: boolean; scopes: string[]; hasProjectScope: boolean }> {
  const status = await runner.run("gh", ["auth", "status"], { timeoutMs: 30_000 });
  if (status.code !== 0) return { loggedIn: false, scopes: [], hasProjectScope: false };
  const text = `${status.stdout}\n${status.stderr}`;
  const match = text.match(/Token scopes:\s*(.+)/);
  const scopes = match
    ? match[1]!.split(",").map((scope) => scope.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
    : [];
  return { loggedIn: true, scopes, hasProjectScope: scopes.includes("project") };
}

export async function runGhGraphql<T>(
  runner: CommandRunner,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const result = await runner.run("gh", ["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query, variables }),
    timeoutMs: 120_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "gh_graphql_failed",
      message: result.stderr.trim() || result.stdout.trim() || "gh api graphql failed",
      details: { code: result.code },
    });
  }
  let body: { data?: T; errors?: Array<{ message: string }> };
  try {
    body = JSON.parse(result.stdout) as { data?: T; errors?: Array<{ message: string }> };
  } catch (error) {
    throw new FactoryError({ code: "gh_graphql_failed", message: "Unexpected GraphQL JSON output", cause: error });
  }
  if (body.errors?.length) {
    throw new FactoryError({
      code: "gh_graphql_failed",
      message: body.errors.map((entry) => entry.message).join("; "),
      details: { errors: body.errors },
    });
  }
  if (!body.data) {
    throw new FactoryError({ code: "gh_graphql_failed", message: "GitHub returned no data" });
  }
  return body.data;
}

export async function verifyProjectReadAccess(runner: CommandRunner): Promise<boolean> {
  const data = await runGhGraphql<{ viewer: { projectsV2: { totalCount: number } } }>(
    runner,
    "query { viewer { projectsV2(first: 1) { totalCount } } }",
  );
  return Boolean(data.viewer);
}

export interface RepositoryAccessInfo {
  defaultBranch: string;
  viewerPermission: string;
}

export async function ensureRepositoryAccess(
  runner: CommandRunner,
  repository: string,
): Promise<RepositoryAccessInfo> {
  const result = await runner.run("gh", ["repo", "view", repository, "--json", "viewerPermission,defaultBranchRef"], {
    timeoutMs: 60_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_repo_access_failed",
      message: `Unable to inspect GitHub repository ${repository}: ${result.stderr.trim()}`,
    });
  }
  const data = JSON.parse(result.stdout) as { viewerPermission?: string; defaultBranchRef?: { name?: string } | null };
  const permission = data.viewerPermission ?? "";
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(permission)) {
    throw new FactoryError({
      code: "onboard_repo_write_required",
      message: `Write permission on ${repository} is required (current permission: ${permission || "unknown"})`,
    });
  }
  const defaultBranch = data.defaultBranchRef?.name;
  if (!defaultBranch) {
    throw new FactoryError({
      code: "onboard_default_branch_missing",
      message: `Repository ${repository} has no default branch`,
    });
  }
  return { defaultBranch, viewerPermission: permission };
}

interface ProjectNode {
  id: string;
  number: number;
  title: string;
  closed: boolean;
  fields: {
    nodes: Array<{
      id?: string;
      name?: string;
      options?: Array<{ id: string; name: string; color: string; description: string }>;
    }>;
  };
}

async function getProject(runner: CommandRunner, owner: string, number: number): Promise<ProjectNode> {
  const data = await runGhGraphql<{ repositoryOwner: { projectV2: ProjectNode | null } | null }>(
    runner,
    "query($owner:String!,$number:Int!){repositoryOwner(login:$owner){... on User { projectV2(number:$number){id number title closed fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name color description}}}}}} ... on Organization { projectV2(number:$number){id number title closed fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name color description}}}}}} }}",
    { owner, number },
  );
  const project = data.repositoryOwner?.projectV2;
  if (!project) {
    throw new FactoryError({ code: "onboard_project_not_found", message: `GitHub Project #${number} not found for owner ${owner}` });
  }
  if (project.closed) {
    throw new FactoryError({
      code: "onboard_project_closed",
      message: `GitHub Project #${number} (${project.title}) is closed; reopen it or choose an open Project`,
    });
  }
  return project;
}

export async function listOpenProjects(runner: CommandRunner, owner: string): Promise<Array<{ number: number; title: string }>> {
  const result = await runner.run("gh", ["project", "list", "--owner", owner, "--limit", "100", "--format", "json"], {
    timeoutMs: 60_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_project_list_failed",
      message: `Unable to list GitHub Projects for ${owner}: ${result.stderr.trim()}`,
    });
  }
  const parsed = JSON.parse(result.stdout) as { projects?: Array<{ number: number; title: string }> } | Array<{ number: number; title: string }>;
  const projects = Array.isArray(parsed) ? parsed : parsed.projects ?? [];
  return projects.map((project) => ({ number: project.number, title: project.title }));
}

export function parseCreatedProjectNumber(stdout: string): number {
  try {
    const parsed = JSON.parse(stdout) as { number?: number };
    if (typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number > 0) return parsed.number;
  } catch {
    // Fall back to URL parsing below.
  }
  const urlMatch = stdout.match(/projects\/(\d+)/) ?? stdout.match(/\b(\d+)\b/);
  if (!urlMatch) {
    throw new FactoryError({ code: "onboard_project_create_failed", message: `Could not determine new Project number from: ${stdout}` });
  }
  return Number(urlMatch[1]);
}

interface StatusOptionInput {
  id?: string;
  name: string;
  color: string;
  description: string;
}

export async function ensureProjectStatusOptions(
  runner: CommandRunner,
  owner: string,
  number: number,
): Promise<ProjectNode> {
  let project = await getProject(runner, owner, number);
  const statusField = project.fields.nodes.find((field) => field.name === "Status" && field.options);
  if (!statusField?.id || !statusField.options) {
    throw new FactoryError({
      code: "project_status_field_missing",
      message: `GitHub Project #${number} has no Status single-select field. Add a Status field on GitHub or choose another Project.`,
    });
  }

  const existing = statusField.options.map((option) => ({
    id: option.id,
    name: option.name,
    color: option.color,
    description: option.description ?? "",
  }));
  const byName = new Map(existing.map((option) => [option.name, option]));
  const consumed = new Set<string>();
  const canonical: StatusOptionInput[] = [];
  for (const desired of PROJECT_STATUS_OPTIONS) {
    let current = byName.get(desired.name);
    if (!current && desired.name === PROJECT_STATUS.ready) {
      // The default GitHub template calls this column Todo: keep its id so
      // existing cards move to Ready instead of losing their Status.
      for (const [alias, target] of Object.entries(PROJECT_STATUS_ALIASES)) {
        if (target !== desired.name) continue;
        const candidate = byName.get(alias);
        if (candidate) {
          current = candidate;
          consumed.add(candidate.name);
          break;
        }
      }
    }
    if (current) consumed.add(current.name);
    canonical.push({
      ...(current ? { id: current.id } : {}),
      name: desired.name,
      color: desired.color,
      description: desired.description,
    });
  }
  // Never delete a custom option or its item assignments; place it after the
  // canonical workflow columns instead.
  const extras: StatusOptionInput[] = existing
    .filter((option) => !consumed.has(option.name))
    .map((option) => ({ id: option.id, name: option.name, color: option.color, description: option.description }));
  const targetOptions: StatusOptionInput[] = [...canonical, ...extras];
  const matches = existing.length === targetOptions.length
    && existing.every((option, index) => {
      const target = targetOptions[index]!;
      return option.name === target.name
        && option.color === target.color
        && option.description === target.description
        && (target.id === undefined || option.id === target.id);
    });
  if (matches) return project;

  await runGhGraphql(
    runner,
    "mutation($fieldId:ID!,$options:[ProjectV2SingleSelectFieldOptionInput!]!){updateProjectV2Field(input:{fieldId:$fieldId,singleSelectOptions:$options}){projectV2Field{... on ProjectV2SingleSelectField{id options{id name}}}}}",
    { fieldId: statusField.id, options: targetOptions },
  );
  project = await getProject(runner, owner, number);
  return project;
}

export async function resolveGitHubProject(
  runner: CommandRunner,
  input: { owner: string; projectNumber?: number; title: string; nonInteractive: boolean },
  select?: (promptText: string, choices: Array<{ value: string; label: string }>) => Promise<string>,
  confirmCreate?: (title: string) => Promise<boolean>,
): Promise<number> {
  if (input.projectNumber !== undefined) {
    await ensureProjectStatusOptions(runner, input.owner, input.projectNumber);
    return input.projectNumber;
  }

  const openProjects = await listOpenProjects(runner, input.owner);
  if (!input.nonInteractive && select) {
    const choices = [
      ...openProjects.map((project) => ({ value: String(project.number), label: `#${project.number} — ${project.title}` })),
      { value: "new", label: `Create new Project "${input.title}"` },
    ];
    const selected = await select("Select an open GitHub Project", choices);
    if (selected !== "new") {
      const number = Number(selected);
      await ensureProjectStatusOptions(runner, input.owner, number);
      return number;
    }
  } else {
    const exact = openProjects.find((project) => project.title === input.title);
    if (exact) {
      await ensureProjectStatusOptions(runner, input.owner, exact.number);
      return exact.number;
    }
  }

  if (confirmCreate && !(await confirmCreate(input.title))) {
    throw new FactoryError({ code: "onboard_project_create_declined", message: "GitHub Project creation was cancelled" });
  }
  const result = await runner.run(
    "gh",
    ["project", "create", "--owner", input.owner, "--title", input.title, "--format", "json"],
    { timeoutMs: 120_000 },
  );
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_project_create_failed",
      message: result.stderr.trim() || "gh project create failed",
    });
  }
  const number = parseCreatedProjectNumber(result.stdout);
  await ensureProjectStatusOptions(runner, input.owner, number);
  return number;
}
