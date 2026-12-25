import type { RunRecord } from "../persistence/runs.js";

export const PROJECT_STATUS = {
  backlog: "Backlog",
  ready: "Ready",
  inProgress: "In Progress",
  pullRequest: "Pull Request",
  done: "Done",
} as const;

export type ProjectStatus = typeof PROJECT_STATUS[keyof typeof PROJECT_STATUS];

export type ProjectStatusColor = "GRAY" | "BLUE" | "GREEN" | "YELLOW" | "ORANGE" | "RED" | "PINK" | "PURPLE";

export interface ProjectStatusOption {
  name: ProjectStatus;
  color: ProjectStatusColor;
  description: string;
}

/** Canonical workflow columns, in the order the board must display them. */
export const PROJECT_STATUS_OPTIONS: readonly ProjectStatusOption[] = [
  { name: PROJECT_STATUS.backlog, color: "GRAY", description: "Tasks waiting to be selected" },
  { name: PROJECT_STATUS.ready, color: "GREEN", description: "Tasks authorized for the software factory" },
  { name: PROJECT_STATUS.inProgress, color: "YELLOW", description: "This is actively being worked on" },
  { name: PROJECT_STATUS.pullRequest, color: "BLUE", description: "Production pull request awaiting end-user approval" },
  { name: PROJECT_STATUS.done, color: "PURPLE", description: "This has been completed" },
];

export const PROJECT_STATUS_ORDER: readonly ProjectStatus[] = PROJECT_STATUS_OPTIONS.map((option) => option.name);

/** Legacy/default option names that should be renamed rather than removed. */
export const PROJECT_STATUS_ALIASES: Readonly<Record<string, ProjectStatus>> = {
  Todo: PROJECT_STATUS.ready,
  "To Do": PROJECT_STATUS.ready,
};

export function projectStatusSlug(status: ProjectStatus): string {
  return status.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

/**
 * Maps an active run to the board column it belongs in. Terminal failures and
 * cancellations return null so the card stays where the human can retry it.
 */
export function projectStatusForRun(run: Pick<RunRecord, "state" | "resumeState">): ProjectStatus | null {
  if (run.state === "done") return PROJECT_STATUS.done;
  if (run.state === "awaiting_master_merge") return PROJECT_STATUS.pullRequest;
  if (run.state === "failed" || run.state === "cancelled" || run.state === "preflight") return null;
  if (run.resumeState === "awaiting_master_merge") return PROJECT_STATUS.pullRequest;
  if (run.resumeState === "done") return PROJECT_STATUS.done;
  return PROJECT_STATUS.inProgress;
}
