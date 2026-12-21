import type { WorkItemRecord, WorkRepository } from "../../persistence/work.js";
import type { SentryIssue } from "./client.js";

export interface SentryIntakePolicy {
  destination: "triage" | "backlog" | "review_only";
  min_events: number;
  min_users: number;
}

export interface SentryIntakeDecision {
  issue: SentryIssue;
  eligible: boolean;
  reason: string;
}

export interface SentryImportResult {
  decisions: SentryIntakeDecision[];
  created: WorkItemRecord[];
  skipped: SentryIntakeDecision[];
}

/** Decides which Sentry issues deserve a work item. The policy is explicit and configuration-driven. */
export function planSentryIntake(issues: SentryIssue[], policy: SentryIntakePolicy): SentryIntakeDecision[] {
  return issues.map((issue) => {
    if (issue.count < policy.min_events) {
      return { issue, eligible: false, reason: `only ${issue.count} events, the policy requires ${policy.min_events}` };
    }
    if (issue.userCount < policy.min_users) {
      return { issue, eligible: false, reason: `only ${issue.userCount} users, the policy requires ${policy.min_users}` };
    }
    return { issue, eligible: true, reason: `${issue.count} events from ${issue.userCount} users` };
  });
}

/** Turns a Sentry issue into a draft work item. It is never authorized and never published automatically. */
export function draftFromIssue(issue: SentryIssue): { id: string; title: string; body: string; acceptanceCriteria: string[] } {
  const id = `sentry-${issue.shortId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
  return {
    id,
    title: issue.title,
    body: [
      `Sentry issue ${issue.shortId}${issue.culprit ? ` in \`${issue.culprit}\`` : ""}.`,
      "",
      `- Level: ${issue.level}`,
      `- Events: ${issue.count}`,
      `- Users affected: ${issue.userCount}`,
      issue.permalink ? `- Link: ${issue.permalink}` : "- Link: unavailable",
      "",
      "This draft was imported from Sentry. It needs intake and human approval before it can become work.",
    ].join("\n"),
    acceptanceCriteria: [
      "The reported error no longer occurs in the affected flow",
      "A regression test covers the cause of the error",
    ],
  };
}

/** Imports eligible Sentry issues as drafts. Review-only destinations create nothing. */
export class SentryIntakeService {
  constructor(private readonly work: WorkRepository) {}

  import(input: { projectId: string; issues: SentryIssue[]; policy: SentryIntakePolicy }): SentryImportResult {
    const decisions = planSentryIntake(input.issues, input.policy);
    const created: WorkItemRecord[] = [];
    const skipped: SentryIntakeDecision[] = [];
    for (const decision of decisions) {
      if (!decision.eligible || input.policy.destination === "review_only") {
        skipped.push(decision);
        continue;
      }
      const draft = draftFromIssue(decision.issue);
      if (this.exists(draft.id)) {
        skipped.push(decision);
        continue;
      }
      created.push(this.work.createDraftWorkItem({
        id: draft.id,
        projectId: input.projectId,
        title: draft.title,
        body: draft.body,
        acceptanceCriteria: draft.acceptanceCriteria,
        kind: "bug",
      }));
    }
    return { decisions, created, skipped };
  }

  private exists(id: string): boolean {
    return this.work.database.prepare("SELECT 1 FROM work_items WHERE id = ?").get(id) !== undefined;
  }
}
