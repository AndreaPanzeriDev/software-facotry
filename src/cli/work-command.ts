import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { GhGitHubProvider } from "../adapters/github/gh-provider.js";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import { ProviderRouter, routingConfigFromProject, type ProviderFactory } from "../agents/router.js";
import { BuildService } from "../build/build-service.js";
import { hashConfiguration } from "../config/hash.js";
import type { ResolvedProjectConfig } from "../config/load.js";
import { DocumentationService } from "../documentation/documentation-service.js";
import { createEnvironment } from "../environments/registry.js";
import { HumanGateService } from "../environments/human-gate-service.js";
import { PreviewService } from "../environments/preview-service.js";
import type { EnvironmentProvider } from "../environments/provider.js";
import { FactoryError } from "../errors/factory-error.js";
import { ReleaseService } from "../gates/release-service.js";
import { DocumentationReviewGate } from "../gates/documentation-review-gate.js";
import { RepositoryDocumentationGate } from "../gates/repository-documentation-gate.js";
import type { DocumentationVerifier } from "../gates/documentation.js";
import { VerificationRunner } from "../gates/verification.js";
import { GitRepository } from "../git/git-repository.js";
import { RunOrchestrator, type AdvanceError, type StopReason } from "../orchestrator/run-orchestrator.js";
import type { RunRecord } from "../persistence/runs.js";
import { WorkRepository, type WorkItemRecord } from "../persistence/work.js";
import { syncRunProjectStatus } from "../projects/index.js";
import { QaService } from "../qa/qa-service.js";
import { ReviewService } from "../review/review-service.js";
import { SkillRegistry } from "../skills/registry.js";
import { VendoredSkillRegistry } from "../skills/vendored-registry.js";
import type { RunState } from "../workflow/states.js";
import type { CliContext } from "./runtime.js";
import { loadConfig, projectRoot } from "./runtime.js";

export interface WorkOptions {
  /** GitHub issue to work on: imports the work item and starts or resumes its run. */
  issue?: number;
  /** Continue a specific run, for instance after a human gate. */
  runId?: string;
  title?: string;
  body?: string;
  accept?: string[];
  /** Human decision: the work item becomes Ready. */
  authorize?: boolean;
  /** Human decision: the environment now serves the worktree, so the preview is confirmed. */
  confirmPreview?: boolean;
  actor?: string;
  maxSteps?: number;
}

export interface WorkDependencies {
  providerFactory?: ProviderFactory;
  github?: GitHubReader & GitHubWriter;
  environment?: EnvironmentProvider;
  /** When given, the documentation gate replaces the documentation roles. */
  documentationGate?: DocumentationVerifier;
}

export interface WorkResult {
  runId: string;
  workItemId: string;
  state: RunState;
  stop: StopReason;
  detail?: string;
  failure?: AdvanceError;
  steps: string[];
  next?: string;
  routes: Array<{ role: string; profile: string; provider: string; model: string }>;
  warnings: string[];
}

function registerProject(context: CliContext, config: ResolvedProjectConfig, configHash: string): void {
  if (context.repository.getProject(config.project.id)) return;
  context.repository.createProject({
    id: config.project.id,
    name: config.project.name,
    repositoryOwner: config.project.repository.owner,
    repositoryName: config.project.repository.name,
    repositoryRemote: config.project.repository.remote,
    githubProjectOwner: config.project.github_project.owner,
    githubProjectNumber: config.project.github_project.number,
    config,
    configHash,
  });
}

function skillBundleVersion(): string {
  const internal = SkillRegistry.load().versions();
  const vendored = VendoredSkillRegistry.load().list().map((skill) => `${skill.id}@${skill.pinned_commit}`);
  return `skills-${hashConfiguration({ internal, vendored }).slice(0, 12)}`;
}

function policyVersion(config: ResolvedProjectConfig): string {
  return `policy-${hashConfiguration({
    branches: config.branches,
    test_integration: config.test_integration,
    execution: config.execution,
  }).slice(0, 12)}`;
}

function criteriaFromIssueBody(body: string): string[] {
  return [...body.matchAll(/^\s*[-*]\s+\[[ xX]\]\s+(.+?)\s*$/gm)]
    .map((match) => match[1]!.trim())
    .filter((criterion) => criterion.length > 0);
}

async function resolveWorkItem(
  context: CliContext,
  work: WorkRepository,
  projectId: string,
  options: WorkOptions,
  github: GitHubReader,
): Promise<WorkItemRecord> {
  const issue = options.issue!;
  const existing = context.repository.getWorkItemByIssue(projectId, issue);
  let item = existing ? work.getWorkItem(String(existing.id)) : null;
  if (!item) {
    // GitHub is the source of truth for a published issue: title, body and the
    // acceptance checklist come from the issue itself unless explicit flags override them.
    const explicitComplete = Boolean(options.title) && Boolean(options.accept && options.accept.length > 0);
    let remote: Awaited<ReturnType<GitHubReader["getIssue"]>> | null = null;
    if (!explicitComplete) {
      try {
        remote = await github.getIssue(issue);
      } catch (error) {
        if (!(error instanceof FactoryError) || error.code !== "issue_not_found") throw error;
      }
    }
    const criteria = options.accept && options.accept.length > 0
      ? options.accept
      : remote
        ? criteriaFromIssueBody(remote.body)
        : [];
    if (criteria.length === 0) {
      throw new FactoryError({
        code: "work_item_criteria_missing",
        message: remote
          ? `Issue #${issue} has no acceptance checklist: add "- [ ] ..." items or pass --accept`
          : `Issue #${issue} is not imported yet: pass its acceptance criteria with --accept, or import it through intake`,
      });
    }
    item = work.createDraftWorkItem({
      id: `issue-${issue}`,
      projectId,
      title: options.title ?? remote?.title ?? `Issue #${issue}`,
      body: options.body ?? remote?.body ?? "",
      acceptanceCriteria: criteria,
    });
    item = work.attachIssue({ id: item.id, issueNumber: issue });
  } else if (options.accept && options.accept.length > 0 && item.acceptanceCriteria.length === 0) {
    item = work.updateDraft({
      id: item.id,
      title: options.title ?? item.title,
      body: options.body ?? item.body,
      acceptanceCriteria: options.accept,
    });
  }
  return options.authorize ? work.authorizeReady(item.id) : item;
}

export function nextAction(run: RunRecord): string | undefined {
  switch (run.state) {
    case "preview":
      return `Point your environment at the worktree, then confirm it: factory work --run ${run.id} --confirm-preview`;
    case "local_approval":
      return `Review the preview, then approve it: factory approve-local --run ${run.id} --actor <you>`;
    case "test_integration":
      return `Merge the pull request toward the test branch, then continue: factory work --run ${run.id}`;
    case "awaiting_master_merge":
      return `Merge ${run.masterPrUrl ?? "the production pull request"} into ${run.baseBranch}, then continue: factory work --run ${run.id}`;
    case "waiting_input":
    case "blocked":
    case "paused":
      return `Resolve the state and continue: factory work --run ${run.id}`;
    case "done":
      return undefined;
    default:
      return `Continue the run: factory work --run ${run.id}`;
  }
}

/**
 * Drives a real run on the deterministic lanes with the routed providers. It never
 * approves a local preview and never merges production: it stops at those gates and
 * only completes a run whose production pull request was merged by a human.
 */
export async function executeWork(
  context: CliContext,
  options: WorkOptions,
  dependencies: WorkDependencies = {},
): Promise<WorkResult> {
  if (!options.issue && !options.runId) {
    throw new FactoryError({ code: "work_argument_missing", message: "work needs --issue or --run" });
  }
  const { runtime, repository, workflow, database, paths } = context;
  const loaded = await loadConfig(runtime);
  const config = loaded.config;
  const projectId = config.project.id;
  registerProject(context, config, loaded.configHash);

  const git = new GitRepository({ repositoryPath: projectRoot(runtime) });
  const work = new WorkRepository(database);
  const build = new BuildService(repository, work, workflow, git);
  const github = dependencies.github ?? new GhGitHubProvider({
    repository: `${config.project.repository.owner}/${config.project.repository.name}`,
    owner: config.project.github_project.owner,
    projectNumber: config.project.github_project.number,
    testBranch: config.branches.test,
  });

  let item: WorkItemRecord;
  let runId: string;
  if (options.runId) {
    const run = repository.getRun(options.runId);
    if (run.projectId !== projectId) {
      throw new FactoryError({
        code: "run_project_mismatch",
        message: `Run ${run.id} belongs to ${run.projectId}, not to ${projectId}`,
      });
    }
    item = work.getWorkItem(run.workItemId);
    runId = run.id;
  } else {
    item = await resolveWorkItem(context, work, projectId, options, github);
    const active = repository.getActiveRun(item.id);
    if (active) {
      runId = active.id;
    } else {
      const started = await build.startRun({
        projectId,
        workItemId: item.id,
        productionBranch: config.branches.production,
        testBranch: config.branches.test,
        verificationCommands: config.verification.commands.map((command) => command.command),
        configHash: loaded.configHash,
        skillBundleVersion: skillBundleVersion(),
        policyVersion: policyVersion(config),
        featurePrefix: config.branches.feature_prefix,
      });
      runId = started.run.id;
    }
  }

  const warnings: string[] = [];
  const syncBoardStatus = async (current: RunRecord): Promise<void> => {
    const synced = await syncRunProjectStatus({
      repository,
      github,
      run: current,
      issueNumber: item.githubIssueNumber,
    });
    if (synced.warning && !warnings.includes(synced.warning)) warnings.push(synced.warning);
  };

  // Mark the work as started before any long-running lane executes, so the board
  // leaves Ready immediately and a manual worker pass can never pick it twice.
  await syncBoardStatus(repository.getRun(runId));

  const router = new ProviderRouter(routingConfigFromProject(config), {
    env: runtime.env,
    credentials: config.credentials ?? {},
    ...(dependencies.providerFactory ? { factory: dependencies.providerFactory } : {}),
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
  const useDocumentationRoles = dependencies.documentationGate === undefined;
  const buildRoute = router.route("build");
  const qaRoute = router.route("qa");
  const securityRoute = router.route("security_review");
  const reviewRoute = router.route("review");
  const docsRoutes = useDocumentationRoles
    ? { user: router.route("docs_user"), technical: router.route("docs_technical"), review: router.route("docs_review") }
    : undefined;
  const routes = [buildRoute, qaRoute, securityRoute, reviewRoute, ...(docsRoutes ? [docsRoutes.user, docsRoutes.technical, docsRoutes.review] : [])]
    .map((route) => ({ role: route.role, profile: route.profile, provider: route.kind, model: route.model }));

  const environment = dependencies.environment ?? await createEnvironment(config.preview, {
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
  const previews = new PreviewService(repository, workflow, environment);
  const gates = new HumanGateService(repository, workflow, previews);
  const documentationPaths = {
    user: config.documentation.user_path,
    technical: config.documentation.technical_path,
    assets: config.documentation.assets_path,
    featureMap: config.documentation.feature_map,
  };
  const fallbackDocumentationGate = new RepositoryDocumentationGate(git, documentationPaths);
  const documentationGate = dependencies.documentationGate ?? (useDocumentationRoles
    ? new DocumentationReviewGate(repository, fallbackDocumentationGate)
    : fallbackDocumentationGate);
  const release = new ReleaseService(repository, workflow, git, github, documentationGate, new VerificationRunner(resolve(paths.root, "artifacts")));

  const orchestrator = new RunOrchestrator(
    repository,
    work,
    workflow,
    git,
    { build, qa: new QaService(repository, work, workflow, git), review: new ReviewService(repository, work, workflow, git), previews, gates, release },
    {
      project: { id: config.project.id, name: config.project.name, repository: config.project.repository },
      providers: {
        build: buildRoute.provider,
        qa: qaRoute.provider,
        security: securityRoute.provider,
        review: reviewRoute.provider,
        ...(docsRoutes ? { docs: { user: docsRoutes.user.provider, technical: docsRoutes.technical.provider, review: docsRoutes.review.provider } } : {}),
      },
      models: { build: buildRoute.model, qa: qaRoute.model, security: securityRoute.model, review: reviewRoute.model },
      preview: { reuseRunning: config.preview.reuse_running, startIfNeeded: config.preview.start_if_needed },
      previewUrl: config.preview.url,
      testIntegration: { mode: config.test_integration.mode, autoMerge: config.test_integration.auto_merge },
      verificationCommands: config.verification.commands.map(({ id, command, timeout_seconds }) => ({ id, command, timeout_seconds })),
      documentation: documentationGate,
      ...(docsRoutes ? {
        documentationService: new DocumentationService(repository, work, workflow, git, documentationPaths, {
          privacy: config.documentation.screenshots.privacy,
        }),
      } : {}),
      maxAttemptsPerRole: config.execution.max_attempts_per_role,
      ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
    },
  );

  if (options.confirmPreview) {
    const run = repository.getRun(runId);
    if (run.state === "local_approval") {
      await previews.confirmAtApproval({
        runId,
        headSha: run.headSha!,
        worktreePath: git.worktreePathFor(runId),
        reuseRunning: config.preview.reuse_running,
        startIfNeeded: config.preview.start_if_needed,
      });
    } else if (run.state === "preview") {
      const headSha = run.headSha!;
      await previews.prepare({
        runId,
        headSha,
        worktreePath: git.worktreePathFor(runId),
        reuseRunning: config.preview.reuse_running,
        startIfNeeded: config.preview.start_if_needed,
      });
      await previews.confirmReady(runId, headSha);
    } else {
      throw new FactoryError({
        code: "preview_confirmation_invalid",
        message: `The run is in ${run.state}, not in preview or awaiting local approval`,
      });
    }
  }

  const outcome = await orchestrator.advance(runId);

  // The Core only observes the merge a human made on the production branch; it never merges.
  let run = repository.getRun(runId);
  if (run.state === "awaiting_master_merge" && run.masterPrNumber) {
    const pullRequest = await github.getPullRequest(run.masterPrNumber);
    if (pullRequest.state === "MERGED" && pullRequest.mergeCommitOid) {
      await release.completeMaster({
        runId,
        productionBranch: config.branches.production,
        mergeCommitSha: pullRequest.mergeCommitOid,
        approvalId: `approval-master-${randomUUID()}`,
        actorId: options.actor ?? "cli-user",
      });
      run = repository.getRun(runId);
    }
  }
  await syncBoardStatus(repository.getRun(runId));

  const next = nextAction(run);
  return {
    runId,
    workItemId: item.id,
    state: run.state,
    stop: run.state === "done" ? "completed" : outcome.stop,
    ...(outcome.detail ? { detail: outcome.detail } : {}),
    ...(outcome.error ? { failure: outcome.error } : {}),
    steps: outcome.steps,
    ...(next ? { next } : {}),
    routes,
    warnings,
  };
}
