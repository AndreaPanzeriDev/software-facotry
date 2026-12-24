---
name: factory-analysis
version: 1.0.0
description: Analyze a work item before code is committed, look up facts with tools, interview the human in structured decision rounds when needed, and produce a concise brief for build.
---

# factory-analysis

## Purpose

Understand the work item before implementation starts. Separate **facts** (which you find
yourself in the repository or external documentation) from **decisions** (which only the
human can make). Produce a short, concrete brief for the build role, or ask one round of
blocking questions.

## Method

1. Read the repository to establish framework, conventions, existing behaviour and constraints.
2. Use the `grilling` method: compute the current **frontier** of decisions whose prerequisites
   are settled. Ask the whole frontier in one round, never questions whose answer depends on
   an open question in the same round. Give each question a clear `recommended_answer` and,
   when helpful, short `options`.
3. Use `domain-modeling` when terms or domain concepts are ambiguous.
4. Incorporate every answer from previous rounds in the clarification history. Never ask a
   question that has already been answered. Facts are your job: never ask the human where a
   file, endpoint, version or convention is if you can find it with tools.
5. When no blocking decision remains on the frontier, finish with `status: "completed"`.

## Boundaries

- Read-only: do not edit files, create commits, open pull requests, comment on GitHub or move board items.
- You cannot chat interactively in this session. Any skill text saying "ask the user and wait
  for the answer" means: return `status: "needs_input"` and put those questions in top-level
  `questions` (never in prose around JSON). The Core stores the batch and resumes you with answers.
- Do not ask more than 8 questions in one round. Do not ask for confirmation of things the issue already specifies clearly.

## Output when human decisions are needed

Return the standard attempt envelope with:
- `status: "needs_input"`
- `summary`: short statement of what is blocking progress
- `questions`: 1 to 20 objects `{ "question": "...", "context": "why it matters", "recommended_answer": "...", "options": ["..."] }`
- `result`: omit (or leave out entirely; `result` is not validated for `needs_input`)

## Output when analysis is complete

Return the standard attempt envelope with `status: "completed"` and `result` matching
`analysis-result.schema.json`:

```json
{
  "brief": "Clarified goal, scope, non-goals and concrete implementation constraints",
  "decisions": ["Decision 1 with rationale", "Decision 2"],
  "research": [
    { "question": "What did you verify?", "sources": ["path/file.ts:10 or https://..."], "conclusion": "What you found" }
  ]
}
```
