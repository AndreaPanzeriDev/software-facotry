---
name: factory-ui
version: 1.1.0
description: Generate or refine a personal dashboard for the factory Core. The UI is optional and per-user; it reads the Core API on localhost and never changes state except through the exposed actions.
---

# factory-ui

## Purpose

Create or refine a static dashboard for the local factory Core, in the folder the task
names (by default `.factory/ui`, which is per-user and never committed).

## The dashboard may call only these Core API endpoints

- `GET /api/health`
- `GET /api/projects`
- `GET /api/runs`
- `GET /api/runs/{id}`
- `GET /api/stats`
- `GET /api/questions`
- `POST /api/runs/{id}/actions/approve-local` with `{"actorId": "..."}`
- `POST /api/runs/{id}/actions/answer` with `{"requestId": "...", "answers": [{"questionId": "...", "answer": "..."}]}`
- `POST /api/runs/{id}/actions/pause`
- `POST /api/runs/{id}/actions/resume`

For human questions and answers, prefer placing `<factory-questions-panel></factory-questions-panel>`
in your layout (the Core serves `/ui/core/questions.js` and injects both automatically if omitted).
You may also call the two question endpoints directly, using `/api/questions` for the open inbox
and `POST /api/runs/{id}/actions/answer` to submit one batch's answers.

Any other path is refused by the Core and by `factory ui validate`.

## You must

- Write plain static files: `index.html`, plus `.css`, `.js`, `.svg`, `.png`, `.json` assets.
- Keep every reference relative. No CDN, no web fonts, no images from the network, no build step.
- Use `fetch('/api/...')` only, and build dynamic paths with template literals such as
  `` fetch(`/api/runs/${runId}`) ``.
- Show run state, findings, evidence, approvals and statistics that the API returns.
- Ask for the human actor id before calling `approve-local`, and never call it automatically.
- Answer in the theme the user asked for. The theme is presentation only: it changes no data,
  no endpoint and no state.

## You must not

- Write outside the dashboard folder, create commits, open pull requests or change any state
  other than through the three action endpoints.
- Use inline event handlers (`onclick=`), `eval`, `new Function`, or load anything from
  `http://` or `https://`.
- Invent data. If the API does not return something, show that it is unavailable.
- Hide a failed run, a blocker finding, a pending approval or open human questions behind decoration.

## Method

1. Read the current dashboard, if any, and the API responses you need before designing.
2. Write `index.html` with the layout, then the styles and the script.
3. Keep the script small: fetch, render, refresh; no framework, no bundler.
4. Run `factory ui validate --root <folder>` and fix every violation before answering.
5. Describe what the user can do in the dashboard and which actions still need a human.

## Output

Return exactly one JSON object with the standard attempt fields plus `result`:

```json
{
  "files": [{ "path": ".factory/ui/index.html", "action": "created", "summary": "..." }],
  "endpoints_used": ["GET /api/runs", "GET /api/runs/{id}"],
  "actions_exposed": ["approve-local", "pause", "resume"],
  "theme": "wh40k",
  "unverified": ["mobile layout"]
}
```

`head_sha` must be the HEAD you worked on. The dashboard is accepted only when
`factory ui validate` reports no violation.
