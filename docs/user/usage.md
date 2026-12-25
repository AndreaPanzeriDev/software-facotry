# Usage guide

This guide walks through the day-to-day use of the factory: preparing work, running
it through the human gates, approving, closing production, and recovering when
something fails. Installation and configuration are in
[installation.md](installation.md).

Throughout this guide `factory` means the compiled CLI entry point described in the
installation guide. If you installed with **Option A (container)**, replace `factory`
in every example below with `./software-factory/bin/factory` so commands run inside
your project container (and run interactive `gh` or agent logins inside the container
as described in the installation guide). All commands run from the root of the project
repository unless stated otherwise.

## How a run moves

A work item moves through these states:

```
preflight -> building -> qa -> review -> preview -> documentation
          -> local_approval -> test_integration -> test_verification
          -> master_pr -> awaiting_master_merge -> done
```

Runs can also be `waiting_input`, `blocked`, `paused`, `cancelled` or `failed`.
Agents never change the state of a run. The Core validates every agent result,
commits, pushes and creates pull requests; it stops every time a human decision is
required.

Human gates:

1. **Preview** (`preview`): you make the worktree visible in the preview environment
   and confirm it.
2. **Local approval** (`local_approval`): you review the preview and the generated
   documentation, then approve locally.
3. **Production merge** (`awaiting_master_merge`): you merge the production pull
   request on GitHub. The Core observes it and only then closes the run.

## GitHub Project board

The project board has five canonical `Status` columns, configured by `factory onboard`:

| Column | Meaning |
| --- | --- |
| `Backlog` | Tasks you create and refine. The factory never picks them up while they stay here. |
| `Ready` | Tasks the factory should pick up. Dragging a card here (or running `factory ready`) is the explicit human authorization. |
| `In Progress` | Set automatically when the factory starts the run; the card stays here through preview and local approval. |
| `Pull Request` | Set automatically when the production pull request is opened for the end user. The temporary PR toward `test` does not move the card. |
| `Done` | Set only after the end user merges the production pull request and the Core verifies the merge. |

Keep a worker loop running to make the board drive the factory:

```sh
factory worker --every 60
```

Each pass reads the cards in `Ready`, imports any missing issue (title, body and
`- [ ]` acceptance checklist), starts the run and moves the card to `In Progress`.
An item in `Ready` that cannot start (for example it lacks acceptance criteria) stays
in `Ready` with an explanatory comment; fix it and the next pass picks it up. A failed
run stays in `In Progress` with a failure comment: move the card back to `Ready` to
retry (or to `Backlog` to refine it). The worker also observes runs waiting for the
production merge and moves merged cards to `Done`; it never merges a pull request
itself. Without the loop, explicit `factory work` commands still update the card
status, but a manual drag to `Ready` is not observed until the next worker pass.

### Existing Project, board or local configuration

If you already have a GitHub Project with cards or an already configured repository,
see [Existing project, existing board or existing local config](installation.md#existing-project-board-or-repository-configuration)
in the installation guide for the full procedure. Key points:

- Target the existing Project explicitly with `factory onboard --github-project <number>`;
  do not rely on title matching in `--yes` mode. `factory setup --github-project <number>`
  alone does **not** update board columns.
- `onboard` rewrites local `.factory` files (and may commit/push with default flags) — use
  `--no-commit --skip-verify-run` and review diffs, or rename/add/reorder the `Status` options
  manually on GitHub if you only want to change the board.
- Stop the worker loop during migration: cards in `Todo` become `Ready` under the same
  option id and can start immediately if a worker is running.
- The worker queues only from board `Ready` (not from old DB `ready_authorized_at` alone),
  while `factory work --issue <n> --authorize` remains an explicit override that can start
  a Backlog card directly.

## Prepare work

### Option A — existing GitHub issue with an acceptance checklist

Create the issue on GitHub with the acceptance criteria as checkboxes:

```markdown
## Acceptance criteria

- [ ] The orders page offers a CSV download
- [ ] The downloaded file has a header row
```

Then start from the issue:

```sh
factory work --issue 42 --authorize
```

Without `--title`, `--body` or `--accept`, the Core reads the issue title, body and
checklist from GitHub. `--authorize` is the explicit human decision that makes the
item Ready for a run. Without it, preflight fails with `preflight_failed` and a
`ready_authorized` check in the details.

For offline use, or for an issue you have not published yet, pass the content
explicitly; explicit flags override the GitHub issue:

```sh
factory work --issue 42 --title "Add CSV export" --accept "The orders page offers a CSV download" --authorize
```

An issue without either a checklist or `--accept` fails with
`work_item_criteria_missing`.

### Option B — intake from a request

```sh
factory intake draft --request "Users need to export orders as CSV" --title "CSV export"
```

This creates a local **draft** work item; it does not create a GitHub issue. Review
the returned draft (`outcome`, `workItem`, `open_questions`). When you agree, approve
it:

```sh
factory intake approve --work-item <work-item-id> --backlog-status Backlog
```

The issue is created on GitHub and placed in the `Backlog` column. When you are
ready to have the factory work on it, move its card to `Ready` on the board (with the
worker loop active) or run:

```sh
factory ready --work-item <work-item-id>
# or, after the local work item exists:
factory ready --issue 42
```

`factory ready` authorizes the item locally and moves its card to `Ready`. If you
want to start a run immediately instead of waiting for the next worker pass, use
`factory work --issue 42 --authorize`.

### Option C — plan a larger change into tickets

```sh
factory plan draft --request "Add CSV export for orders" --source-work-item <id>
factory plan approve --plan <plan-id>
factory plan publish --plan <plan-id>
```

`publish` creates one GitHub issue per ticket in dependency order, in the `Backlog`
column. It never authorizes Ready; move the tickets you want to run to `Ready` (or
run `factory ready` for them).

### Option D — research documentation

```sh
factory research --question "How should CSV fields with commas be quoted?"
```

Every instruction in the result must cite a recorded source. The research record is
stored locally.

## Start and continue a run

```sh
factory work --issue 42 --authorize      # starts the run
factory work --run <run-id>              # continues it after any stop
```

`factory work` prints a JSON summary. Important fields:

- `routes`: the role, profile, provider and model chosen for this run;
- `steps`: the lanes completed in this invocation;
- `next`: the next human action, with the exact command when relevant;
- `failure`: on failure, its `code`, `message` and details.

Exit codes: `1` when the run stopped as `failed`; `0` for human gates, waiting states
and completed runs. Check both the exit code and the JSON `state`.

A single `work` call drives build, QA, security review, review, preview and
documentation until it needs you. Depending on the preview configuration it usually
stops at `preview` or `local_approval`.

### Typed errors and retries

Retryable failures such as `provider_rate_limited` are retried within
`execution.max_attempts_per_role` with bounded backoff. A non-retryable failure fails
immediately. When the budget is exhausted the run stops in `failed` with the last
error in `failure`.

If `work` exits `1`, fix the reported problem and run `factory work --run <run-id>`
again; the state machine preserves the state, worktree and history.

## Human gate 1 — preview

When the run stops at `preview`, start or point your existing local environment at the
feature worktree (the command output or `next` names the run; the worktree is under
`.factory/worktrees/<run-id>` in the project repository, or under the configured
worktree root). Verify that the preview URL serves the change, then confirm:

```sh
factory work --run <run-id> --confirm-preview
```

- With `preview.reuse_running: true` (default), the factory does not touch an
  environment that is already healthy. It asks you to point it at the worktree and
  confirm.
- If you set `preview.start_if_needed: true` and the factory starts the preview
  process itself, an owned, healthy preview is confirmed automatically.
- `--confirm-preview` also works at `local_approval`, in case the run HEAD moved after
  the last confirmation (for example on an older run).

After confirmation the run enters documentation: the user role observes the preview
in the browser and writes the user manual with screenshots, the technical role writes
the technical manual and `.factory/feature-map.json`, and the documentation reviewer
checks coverage, traceability, agreement with the code and screenshot safety. The
Core commits the documentation and returns the run to `local_approval`.

A failed documentation round is discarded automatically; fix the cause and run `work`
again. A worktree that was already dirty before the documentation lane started is
never cleaned.

## Human gate 2 — local approval

Review what the run produced:

- the preview at the preview URL;
- the user manual under `docs/user/` and the screenshots under `docs/assets/`;
- the technical manual under `docs/technical/` and `.factory/feature-map.json`;
- evidence and findings stored in the factory database (`factory status`, `factory stats`, or `GET /api/runs/<id>` via the Core API).

When satisfied:

```sh
factory approve-local --run <run-id> --actor your-name
```

This records a local human approval and moves the run to `test_integration`. The
approval is tied to the exact run HEAD and a ready preview at that HEAD.

If you want to stop instead, use `factory pause --run <run-id>`,
`factory resume --run <run-id>`, or `factory stop --run <run-id>`. These preserve
history and state.

## Test integration and production pull request

Continue the run:

```sh
factory work --run <run-id>
```

With `test_integration.mode: "pull_request"` (default) the Core:

1. opens a pull request toward the test branch (ready when `auto_merge` is on, draft
   when a human must merge it);
2. merges it automatically when `auto_merge` is true, or stops and waits for a human
   merge when false; after a human merge, `factory work --run <run-id>` picks it up;
3. fetches the test branch, verifies the merge commit is reachable from it, and runs
   the configured verification commands on a detached worktree of the merge commit;
4. opens the production pull request from the feature branch after verifying the
   merge preview against the current production branch and requiring the approved
   documentation review evidence at the HEAD.

With `mode: "direct_merge"` the Core merges locally into `test`, pushes and verifies.
The test branch is always reached before any production pull request.

When the production pull request is ready, `work` stops at `awaiting_master_merge`,
prints the PR URL in `next`, and moves the board card to `Pull Request`.

### Human gate 3 — merge production

Review and merge the pull request **on GitHub**. The Core never merges production.
Then observe the merge and close the run:

```sh
factory work --run <run-id>
```

The Core confirms the pull request is merged, fetches the production branch, verifies
the merge commit is reachable from `origin/<production>`, records the approval and
moves the run and board card to `done` / `Done`. If someone else pushed to production,
the fetch and ancestry check still apply.

## Running without supervision (`worker`)

One scheduling pass:

```sh
factory worker
```

It reads the GitHub Project cards in `Ready`, imports and authorizes their issues
(up to `execution.max_concurrent_runs` new runs per pass), drives each until its next
human gate or failure, and moves the card to `In Progress` as soon as the run starts.
It also completes runs whose production pull request was merged, verifying the merge
on the production branch and moving those cards to `Done`. Every outcome is posted
as an idempotent status comment on the GitHub issue. It never approves local work and
never merges a pull request.

Repeat passes with a pause:

```sh
factory worker --every 60
```

Stop it with Ctrl+C between passes. The pass holds the Core lock while running, so do
not start another factory command simultaneously.

## Recovering remote operations

Every mutation on GitHub (issue, comment, pull request, merge, push) is recorded in
`remote_operations` and is not retried silently. Inspect operations:

```sh
factory remote-ops list
factory remote-ops list --run <run-id>
```

If a run failed or was interrupted during a GitHub operation and the operation is
`unknown`, `in_flight` or `failed`, first reconcile it against GitHub:

```sh
factory remote-ops reconcile --run <run-id>
factory remote-ops reconcile --key <idempotency-key>
```

Reconcile looks for the hidden `factory-op:<key>` marker. If GitHub confirms the
operation, the record is marked `confirmed` with its remote reference. If not found,
it stays `unknown`; nothing is confirmed by guesswork.

A known-`failed` operation with no remote effect can be explicitly discarded so the
next `work` can plan it again:

```sh
factory remote-ops retry --key <idempotency-key>
```

Only `failed` operations may be retried explicitly. `unknown` and `in_flight`
operations must be reconciled first. Then run `factory work --run <run-id>` to
continue.

## Documentation bootstrap

For a project that has no documentation yet, or to align both manuals with the code,
run on a dedicated branch:

```sh
factory docs bootstrap --url http://127.0.0.1:3000
```

The documentation roles are routed through your configured provider profiles like
every other role. This creates or aligns documentation and opens a **draft** pull
request to the production branch; it never merges it. Review the draft pull request
yourself.

## Optional dashboard (`/factory-ui`)

Generate or refine a static personal dashboard under `.factory/ui` (git-ignored):

```sh
factory ui generate --theme "wh40k" --title "My Factory"
```

`ui generate` runs the routed `ui` role with the internal `/factory-ui` skill. The
dashboard may only call the Core API on localhost; the theme changes presentation, not
data, endpoints or state. The generated files are validated before accepted.

```sh
factory ui validate
factory ui serve --port 4317
```

Open `http://127.0.0.1:4317/` in your browser. `ui serve --read-only` exposes the data
API without the run actions. The dashboard is optional and per-user; it is never
committed. The API is loopback-only and exposes:

- `GET /api/health`, `/api/projects`, `/api/runs`, `/api/runs/{id}`, `/api/stats`;
- `POST /api/runs/{id}/actions/approve-local` with `{"actorId":"..."}`, `/pause`,
  `/resume`.

### What the dashboard looks like

This is a real dashboard generated by `factory ui generate` with the
`Warhammer 40,000 gothic` theme and served by `factory ui serve`, populated with a
disposable demo project (`example-org/portal`) and synthetic run data:

![Dashboard overview: pending approval banner, statistics cards, attempts by role and project summary](../assets/dashboard-overview.png)

Scrolling down, the dashboard lists runs and exposes the human actions. Local
approval requires typing the human actor id and clicking the button yourself; the
dashboard never approves automatically:

![Run roster and action controls; the local approval button stays disabled until a human actor id is entered](../assets/dashboard-actions.png)

The theme is presentation only. In a real project the names, runs, evidence and
findings come from your own factory database through the Core API.

## Monitoring and maintenance

```sh
factory status                  # runs of the current project
factory status --all            # runs of every registered project
factory projects                # registered projects and run counts
factory stats                   # attempts, findings, approvals, evidence, usage
factory stats --all
factory providers               # role -> profile -> provider -> model routing
factory doctor                  # configuration, database and documentation health
```

`factory prune` removes feature worktrees and role scratch directories of terminal
runs (`done`, `cancelled`, `failed`):

```sh
factory prune
factory prune --run <run-id>    # refuses a non-terminal run
```

Active runs and worktrees of other projects are never touched. A terminal run keeps
its branch on GitHub; prune only cleans local worktrees and scratch directories.

## Troubleshooting

- **Run stopped at `failed`**: read `failure.code`, `failure.message` and `details`.
  `work` exits `1`; `remote-ops` helps with GitHub mutations; retry `work --run`.
- **`provider_rate_limited`**: wait for the provider quota to return. Retries within
  the budget are automatic; the provider may report `retryAfterMs`.
- **`provider_capability_missing`**: the chosen model lacks a role capability. For
  example `docs_user` needs `browser`, `docs_research` needs `web_search` or
  `web_fetch`. Pick a capable profile; for OpenCode declare capabilities honestly in
  `options.capabilities`.
- **`provider_profile_not_found` / `provider_independence_violation`**: fix
  `.factory/local.json` profiles or role assignments in `.factory/project.json`.
- **`preview_not_ready`**: make the preview URL healthy and confirm with
  `work --run <run-id> --confirm-preview`; at `local_approval` the same flag
  reconfirms the current HEAD.
- **`gh_command_failed` / `remote_fetch_failed`**: check `gh auth status` and network;
  both `gh` and `git fetch` time out after 120 seconds. Then reconcile with
  `remote-ops`.
- **`test_merge_unverified` / `master_merge_unverified`**: the merge commit is not
  reachable from the fetched remote branch. Confirm the merge on GitHub and retry;
  use `remote-ops reconcile` if the operation outcome is uncertain.
- **`remote_operation_unknown` / `remote_operation_conflict`**: run
  `factory remote-ops list --run <run-id>` and `reconcile` before retrying; never
  repeat an unknown mutation blindly.
- **`work_item_criteria_missing`**: add `- [ ] ...` items to the issue body or pass
  `--accept` flags; check headers and checklist syntax.
- **`dashboard_invalid`**: the generated dashboard referenced the network, used inline
  handlers or `eval`, had an unsupported file or called an endpoint outside the Core
  API. Fix the files or regenerate with `ui generate`.
- **`schemas_not_found`**: rebuild the CLI from the current checkout
  (`npx --yes pnpm@12.30.1 build`) and run the compiled `dist/cli/main.js`; the CLI
  resolves schemas from its package directory.

## Limits to keep in mind

- **Personal, single-user, local.** There is no authentication or multi-user role
  system; approval actors are CLI arguments by design. The Core API and UI bind to
  loopback only.
- **Provider trust boundary.** With CLI adapters (`opencode`, `codex`, `claude_code`)
  the local agent binary has the tools its own configuration permits. The Core
  enforces transitions, commits, paths, outputs and gates, but does not sandbox every
  read. The HTTP (`openrouter`) adapter is the fully Core-enforced path; OpenCode
  profiles can point to a restricted custom agent with `options.agent` and declare
  honest capabilities. See the README section “Providers and routing”.
- **Keychain credentials are not read yet.** Use environment-variable credentials
  (`type: "env"`).
- **No daemon.** `worker` is a command you run or loop with `--every`; it is not a
  background service. Board automation (`Ready` pickup and `Done` after a merge)
  only happens while that loop is running; explicit `factory work` commands still
  update the board without it.
- **Disposable test repositories.** Treat this as a personal preview of the factory,
  not a production release system.
