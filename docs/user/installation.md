# Installation guide

This guide is for the person using the factory on their own machine. It covers the
prerequisites, the build, the project configuration and the provider setup. For the
daily workflow see [usage.md](usage.md).

## Prerequisites

- **Node.js 24 or newer** (`node --version`).
- **pnpm 12.30.1**. If Corepack is unavailable, invoke it through `npx` as shown below.
- **Git** with push access to the project repository.
- **GitHub CLI (`gh`)** installed and logged in to the account that can write the
  project repository and its GitHub Project:

  ```sh
  gh auth status
  ```

- **An agent provider**. The simplest is OpenCode (`opencode` on your `PATH`) with a
  subscription or API access to a model. Claude Code, Codex and any
  OpenAI-compatible HTTP endpoint through OpenRouter are also supported. See
  [Provider profiles](#provider-profiles).

- Optional: a Sentry token (`SENTRY_AUTH_TOKEN`) for the Sentry integration.

The factory is personal and single-user. It listens only on `127.0.0.1` and assumes
the person running it is the only human actor. Use disposable repositories while you
try it.

## Install and verify the factory

Clone the factory repository and install its dependencies:

```sh
git clone <factory-repository-url> software-factory
cd software-factory
npx --yes pnpm@12.30.1 install --frozen-lockfile
npx --yes pnpm@12.30.1 typecheck
npx --yes pnpm@12.30.1 build
npx --yes pnpm@12.30.1 test
```

The compiled CLI is `dist/cli/main.js`. To call it from any project directory, create
a small wrapper or alias pointing to this absolute path, for example:

```sh
alias factory='node /absolute/path/to/software-factory/dist/cli/main.js'
```

Every command is also runnable as `node /absolute/path/to/software-factory/dist/cli/main.js <command>`.

The default local state directory is `~/.factory` (`%APPDATA%/Factory` on Windows).
Set `FACTORY_HOME` to isolate a test or use another location:

```sh
export FACTORY_HOME=/path/to/isolated/factory-home
```

## Prepare the project repository

All commands other than the global ones run **inside the project repository** you
want the factory to work on. Clone that repository and make sure it has the production
branch and the test branch, for example `master` and `test`:

```sh
cd /path/to/your-project
gh auth status
```

### 1. Write `.factory/project.json`

The fastest way is `factory setup` from the project root. The defaults are production
branch `master`, test branch `test`, a pull request toward `test`, preview adapter
`manual`, and documentation under `docs/`.

```sh
factory setup \
  --id my-project \
  --name "My project" \
  --repository owner/my-project \
  --github-project 1 \
  --verify "pnpm test"
```

Useful optional flags:

- `--production <branch>` and `--test <branch>`: branch names (they must differ).
- `--test-pr off`: integrate directly into `test` instead of opening a pull request.
- `--preview-adapter manual|existing_command|docker_compose|kubernetes|storybook`:
  how the preview is provided.
- `--preview-url <url>` and `--preview-health-path <path>`: where the preview is
  checked.
- `--preview-command <command...>` for `existing_command` or `storybook`;
  `--preview-service`, `--preview-compose-file`, `--preview-context`,
  `--preview-namespace`, `--preview-up`, `--preview-down` for Compose or Kubernetes.
- `--verify <command...>`: verification commands used for the test branch and the
  production pull request. At least one is required by the preflight checks; pass it
  once or edit the file afterwards.

`factory setup` validates the configuration, writes a backup of any previous file
under `.factory/backups/`, and registers the project in the local database.
`factory setup --show` prints the resolved configuration. `factory doctor` checks the
database, configuration and whether user/technical documentation exists.

`setup` writes `preview.start_if_needed: false` by default. With the default
`reuse_running: true`, the factory reuses an environment you already started and
waits for you to confirm it. If you want the factory to start and own the preview
process, set `preview.start_if_needed` to `true` in `.factory/project.json` (for
example for `existing_command` or `docker_compose`).

<a id="provider-profiles"></a>

### 2. Provider profiles in `.factory/local.json`

Profiles are personal and stay in `.factory/local.json`, which must not be committed.
The file is validated by the same schema as the project configuration. A minimal
configuration for OpenCode:

```json
{
  "schema_version": 1,
  "providers": {
    "default_profile": "local",
    "profiles": {
      "local": { "provider": "opencode", "model": "deepseek-v4.1-flash" }
    }
  }
}
```

All fifteen roles use the default profile unless `.factory/project.json` assigns a
role to another profile. For example, to require that review runs on a different
adapter from build:

Add a second profile to `.factory/local.json`:

```json
{
  "providers": {
    "default_profile": "local",
    "profiles": {
      "local": { "provider": "opencode", "model": "deepseek-v4.1-flash" },
      "independent": { "provider": "claude_code", "model": "sonnet" }
    }
  }
}
```

and assign the role in `.factory/project.json`:

```json
{
  "providers": {
    "default_profile": "local",
    "roles": { "review": { "profile": "independent", "independent_from": ["build"] } }
  }
}
```

The Core refuses a role whose `independent_from` would resolve to the same adapter
as the role it must be independent from (`provider_independence_violation`).

Profiles can carry an `options` object:

| Provider | Required `model` | Optional `options` |
| --- | --- | --- |
| `opencode` | model name | `agent` (a restricted OpenCode agent), `capabilities` (honest boolean overrides such as `browser`, `webSearch`, `webFetch`) |
| `claude_code` | model name | `bare` (true/false), `mcp_config`, `mcp_tools` |
| `codex` | model name | `sandbox` (`read-only`, `workspace-write`, `danger-full-access`) |
| `openrouter` | model name | `credential` (credential reference), `base_url` |

Credentials are references, never literals. Put the environment variable name in
`.factory/local.json` and the value in your shell environment:

```json
{
  "schema_version": 1,
  "providers": {
    "default_profile": "local",
    "profiles": {
      "http": {
        "provider": "openrouter",
        "model": "your-model",
        "options": { "credential": "openrouter" }
      }
    }
  },
  "credentials": {
    "openrouter": { "type": "env", "name": "OPENROUTER_API_KEY" }
  }
}
```

Only environment credentials are read today. Keychain references are rejected with
`credential_unsupported`.

Check the routing and provider health from the project root:

```sh
factory providers
factory providers --check
```

Credentials must never appear in `.factory/project.json` or `.factory/local.json` as
literal values; the configuration loader rejects secret-like fields and values.

### 3. Preview environment

The preview is how you inspect the worktree before approving it. Choose one adapter:

- **`manual`** (default): you run or point your existing local environment at the
  worktree yourself; the factory checks the URL and waits for your confirmation.
- **`existing_command`**: the factory knows the project's command, for example
  `./scripts/preview.sh`. It reuses a healthy environment by default and never stops
  or restarts processes it did not start.
- **`docker_compose`**, **`kubernetes`**, **`storybook`**: same rules with the
  corresponding service or namespace configuration.

The default preview URL is `http://127.0.0.1:3000` and the health path is `/`. Adjust
them with `--preview-url` and `--preview-health-path` if your project serves
elsewhere.

## Optional integrations

### Sentry

With `SENTRY_AUTH_TOKEN` exported:

```sh
factory sentry connect
factory sentry issues --limit 25
```

`connect` discovers organization and project when the token is unambiguous and
writes the integration into `.factory/project.json` with a credential reference in
`.factory/local.json`. `issues` imports eligible issues as **draft** work items; they
still need human triage and Ready authorization. `factory setup` attempts the same
auto-connect when the token is present.

### GitHub

The factory uses the authenticated `gh` CLI. `gh auth status` must show a logged-in
account with repository write access and access to the configured GitHub Project.
The test and production branches must exist on the remote; the factory creates only
feature branches, documentation branches and pull requests.

## First run checklist

```sh
cd /path/to/your-project
factory doctor
factory providers --check
factory status
```

Then follow [usage.md](usage.md) to prepare an issue, run it through the human gates
and close the production pull request.

## Troubleshooting setup

- `invalid_repository`: use `--repository owner/name`.
- `config_branches_conflict`: production and test branches must differ.
- `environment_config_invalid`: a preview adapter requires its own command/service
  options (for example `--preview-command` for `existing_command`).
- `provider_profile_not_found`: no profile with that name exists in
  `.factory/local.json`; add it or change the role assignment.
- `provider_capability_missing`: the selected model lacks a capability a role needs
  (for example `docs_user` needs `browser`). Choose another profile or declare the
  capability honestly in the profile options.
- `config_secret_field` / `config_secret_detected`: remove literal secrets or
  secret-named fields from configuration files and use credential references.
- `gh_not_installed` / `gh_command_failed`: install `gh`, run `gh auth status`, check
  network access. `gh` calls time out after 120 seconds.
- `doctor` warns that documentation is incomplete: run `factory docs bootstrap` or add
  both manuals, and use the documentation lane on a real run.
