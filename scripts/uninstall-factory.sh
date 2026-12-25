#!/usr/bin/env bash
# Remove Software Factory local state from a project repository.
# Run inside the target project repository:
#   bash /path/to/software-factory/scripts/uninstall-factory.sh
# The script never touches GitHub, issue/PR history or the software-factory checkout itself.
set -euo pipefail

DRY_RUN=0
YES=0
FORCE=0
CLEAN_REPO=0
KEEP_STATE=0
KEEP_CONTAINER=0
KEEP_DB=0
KEEP_LOCAL=0
ENGINE_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: bash scripts/uninstall-factory.sh [options]

Run this command from inside the project repository where Software Factory was installed.

Options:
  --dry-run                 Show what would be removed without changing anything
  --yes                     Non-interactive: remove all safe local state (never tracked files)
  --force                   Allow forced removal of running containers and dirty worktrees
  --engine <docker|podman>  Container engine to inspect/remove (auto-detected by default)
  --clean-repo              Also remove tracked .factory/project.json (git rm) and exact
                            factory entries from .gitignore (never commits or pushes)
  --keep-state              Keep the project-local software-factory/ directory
  --keep-container          Keep the container and its image
  --keep-db                 Keep the project registration in the host factory database
  --keep-local              Keep .factory local files and worktrees
  -h, --help                Show this help

Containers are only removed when their labels prove they belong to this project.
GitHub (issues, pull requests, branches, Project board) is never modified.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes) YES=1; shift ;;
    --force) FORCE=1; shift ;;
    --clean-repo) CLEAN_REPO=1; shift ;;
    --keep-state) KEEP_STATE=1; shift ;;
    --keep-container) KEEP_CONTAINER=1; shift ;;
    --keep-db) KEEP_DB=1; shift ;;
    --keep-local) KEEP_LOCAL=1; shift ;;
    --engine)
      [ "$#" -ge 2 ] || { echo "Error: --engine needs a value" >&2; exit 2; }
      ENGINE_OVERRIDE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
info() { printf '[factory-uninstall] %s\n' "$*" >&2; }
warn() { printf '[factory-uninstall] WARN: %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

has_tty() { [ -e /dev/tty ] && ( : < /dev/tty ) 2>/dev/null; }

ask_confirm() {
  local question="$1" default="${2:-N}" answer hint
  if [ "$default" = "Y" ]; then hint="Y/n"; else hint="y/N"; fi
  if has_tty; then
    printf '%s [%s]: ' "$question" "$hint" >&2
    read -r answer < /dev/tty
  else
    printf '%s [%s]: ' "$question" "$hint" >&2
    read -r answer || answer=""
  fi
  answer="${answer:-$default}"
  case "${answer,,}" in y|yes|s|si) return 0 ;; *) return 1 ;; esac
}

[ -n "${ENGINE_OVERRIDE:-}" ] && case "$ENGINE_OVERRIDE" in docker|podman) ;; *) die "Invalid engine '$ENGINE_OVERRIDE' (expected docker or podman)" ;; esac

PROJECT_DIR="$(git rev-parse --show-toplevel 2>/dev/null)" || die "Run this command inside the target project's Git repository."
PROJECT_DIR="$(cd "$PROJECT_DIR" && pwd -P)"
STATE_DIR="$PROJECT_DIR/software-factory"
FACTORY_DIR="$PROJECT_DIR/.factory"

# Read only the three generated runtime.env assignments in a subshell so we never
# overwrite our own shell variables.
RUNTIME_ENGINE=""
RUNTIME_CONTAINER_NAME=""
RUNTIME_PROJECT_DIR=""
if [ -f "$STATE_DIR/runtime.env" ]; then
  runtime_out="$(bash -c '
    set -e
    ENGINE=""; CONTAINER_NAME=""; PROJECT_DIR=""
    source "$1" >/dev/null 2>&1 || exit 1
    printf "%s\n%s\n%s\n" "${ENGINE:-}" "${CONTAINER_NAME:-}" "${PROJECT_DIR:-}"
  ' bash "$STATE_DIR/runtime.env" 2>/dev/null || true)"
  if [ -n "$runtime_out" ]; then
    RUNTIME_ENGINE="$(printf '%s\n' "$runtime_out" | sed -n '1p')"
    RUNTIME_CONTAINER_NAME="$(printf '%s\n' "$runtime_out" | sed -n '2p')"
    RUNTIME_PROJECT_DIR="$(printf '%s\n' "$runtime_out" | sed -n '3p')"
  fi
fi

# Derive the same deterministic names used by scripts/setup-container.sh.
SLUG="$(basename "$PROJECT_DIR" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' | sed 's/^-*//; s/-*$//')"
[ -n "$SLUG" ] || SLUG="project"
HASH="$(printf '%s' "$PROJECT_DIR" | sha256sum | cut -c1-8)"
DERIVED_CONTAINER_NAME="sf-${SLUG}-${HASH}"
DERIVED_IMAGE_NAME="software-factory-local:${SLUG}-${HASH}"

CONTAINER_NAME="${RUNTIME_CONTAINER_NAME:-$DERIVED_CONTAINER_NAME}"
IMAGE_NAME="$DERIVED_IMAGE_NAME"
RUNTIME_MISMATCH=0
if [ -n "$RUNTIME_PROJECT_DIR" ] && [ "$RUNTIME_PROJECT_DIR" != "$PROJECT_DIR" ]; then
  RUNTIME_MISMATCH=1
fi

# Engine detection. Prefer runtime.env, then --engine, then a reachable daemon.
ENGINE=""
if [ "$RUNTIME_MISMATCH" -eq 0 ]; then
  if [ -n "$ENGINE_OVERRIDE" ]; then
    ENGINE="$ENGINE_OVERRIDE"
  elif [ -n "$RUNTIME_ENGINE" ]; then
    case "$RUNTIME_ENGINE" in docker|podman) ENGINE="$RUNTIME_ENGINE" ;; esac
  fi
fi
if [ -z "$ENGINE" ]; then
  for candidate in docker podman; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" info >/dev/null 2>&1; then
      ENGINE="$candidate"
      break
    fi
  done
fi
if [ -z "$ENGINE" ]; then
  for candidate in docker podman; do
    if command -v "$candidate" >/dev/null 2>&1; then
      ENGINE="$candidate"
      break
    fi
  done
fi

CONTAINER_EXISTS=0
CONTAINER_MANAGED=0
CONTAINER_RUNNING=0
IMAGE_EXISTS=0
IMAGE_OTHER_USERS=""
ENGINE_USABLE=0

detect_container() {
  [ "$RUNTIME_MISMATCH" -eq 0 ] || return 0
  [ -n "$ENGINE" ] || return 0
  command -v "$ENGINE" >/dev/null 2>&1 || return 0
  if ! "$ENGINE" info >/dev/null 2>&1; then
    return 0
  fi
  ENGINE_USABLE=1
  if "$ENGINE" container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    CONTAINER_EXISTS=1
    local managed project_label running image
    managed="$("$ENGINE" inspect -f '{{ index .Config.Labels "software-factory.managed" }}' "$CONTAINER_NAME" 2>/dev/null || true)"
    project_label="$("$ENGINE" inspect -f '{{ index .Config.Labels "software-factory.project-dir" }}' "$CONTAINER_NAME" 2>/dev/null || true)"
    if [ "$managed" = "true" ] && [ "$project_label" = "$PROJECT_DIR" ]; then
      CONTAINER_MANAGED=1
    fi
    running="$("$ENGINE" inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || true)"
    [ "$running" = "true" ] && CONTAINER_RUNNING=1
    image="$("$ENGINE" inspect -f '{{.Config.Image}}' "$CONTAINER_NAME" 2>/dev/null || true)"
    [ -n "$image" ] && IMAGE_NAME="$image"
  fi
  if "$ENGINE" image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
    IMAGE_EXISTS=1
    IMAGE_OTHER_USERS="$("$ENGINE" ps -a --filter "ancestor=$IMAGE_NAME" --format '{{.Names}}' 2>/dev/null | while IFS= read -r name; do [ -n "$name" ] && [ "$name" != "$CONTAINER_NAME" ] && printf '%s ' "$name"; done || true)"
  fi
}
detect_container

# State directory detection and marker validation.
STATE_DIR_EXISTS=0
STATE_DIR_RECOGNIZED=0
if [ -e "$STATE_DIR" ] || [ -L "$STATE_DIR" ]; then
  STATE_DIR_EXISTS=1
  if [ -f "$STATE_DIR/runtime.env" ] || [ -f "$STATE_DIR/bin/factory" ] || [ -f "$STATE_DIR/Containerfile" ] || [ -d "$STATE_DIR/state" ] || [ -d "$STATE_DIR/home" ]; then
    STATE_DIR_RECOGNIZED=1
  fi
fi

# Project id and native DB detection.
read_project_id() {
  local file="$FACTORY_DIR/project.json"
  [ -f "$file" ] || return 0
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const id=j&&j.project&&j.project.id?String(j.project.id):"";process.stdout.write(id)}catch{}' "$file" 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$file" <<'PY' 2>/dev/null || true
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        value = json.load(handle)
    print(str((value.get("project") or {}).get("id") or ""), end="")
except Exception:
    pass
PY
  else
    sed -n 's/^[[:space:]]*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$file" | head -n 1
  fi
}
PROJECT_ID="$(read_project_id)"
DB_PATH="${FACTORY_HOME:-${HOME:-}/.factory}/factory.db"
# Keep the path stable when FACTORY_HOME already points at the root.
if [ -n "${FACTORY_HOME:-}" ]; then DB_PATH="$FACTORY_HOME/factory.db"; fi
DB_EXISTS=0
DB_PROJECT_FOUND=0
DB_ACTIVE_RUNS=0
[ -f "$DB_PATH" ] && DB_EXISTS=1

run_sql_read() {
  local db="$1" query="$2"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$db" "$query" <<'PY' 2>/dev/null || true
import sqlite3, sys
try:
    connection = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
    try:
        for row in connection.execute(sys.argv[2]):
            print("|".join("" if value is None else str(value) for value in row))
    finally:
        connection.close()
except Exception:
    pass
PY
  elif command -v node >/dev/null 2>&1; then
    node --no-warnings -e '
      const { DatabaseSync } = require("node:sqlite");
      try {
        const db = new DatabaseSync(process.argv[1], { readOnly: true });
        for (const row of db.prepare(process.argv[2]).all()) console.log(Object.values(row).map(v => v == null ? "" : String(v)).join("|"));
        db.close();
      } catch {}
    ' "$db" "$query" 2>/dev/null || true
  elif command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -batch -noheader "$db" "$query" 2>/dev/null || true
  fi
}

run_sql_write() {
  local db="$1" query="$2"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$db" "$query" <<'PY' 2>/dev/null || true
import sqlite3, sys
try:
    connection = sqlite3.connect(sys.argv[1])
    try:
        connection.execute("PRAGMA foreign_keys = ON")
        cursor = connection.execute(sys.argv[2])
        connection.commit()
        print(cursor.rowcount)
    finally:
        connection.close()
except Exception:
    pass
PY
  elif command -v node >/dev/null 2>&1; then
    node --no-warnings -e '
      const { DatabaseSync } = require("node:sqlite");
      try {
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA foreign_keys = ON");
        const result = db.prepare(process.argv[2]).run();
        db.close();
        console.log(String(result.changes ?? ""));
      } catch {}
    ' "$db" "$query" 2>/dev/null || true
  elif command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -batch -noheader "$db" "PRAGMA foreign_keys=ON; $query; SELECT changes();" 2>/dev/null || true
  fi
}

if [ "$DB_EXISTS" -eq 1 ]; then
  if [ -n "$PROJECT_ID" ]; then
    escaped_id="${PROJECT_ID//\'/\'\'}"
    found="$(run_sql_read "$DB_PATH" "SELECT COUNT(*) FROM projects WHERE id = '$escaped_id';" | head -n 1 | tr -dc '0-9')"
    [ "${found:-0}" -gt 0 ] && DB_PROJECT_FOUND=1
    active="$(run_sql_read "$DB_PATH" "SELECT COUNT(*) FROM runs WHERE project_id = '$escaped_id' AND completed_at IS NULL;" | head -n 1 | tr -dc '0-9')"
    DB_ACTIVE_RUNS="${active:-0}"
  fi
fi

# Local .factory artifacts and worktrees.
LOCAL_PATHS=()
[ -e "$FACTORY_DIR/local.json" ] && LOCAL_PATHS+=("$FACTORY_DIR/local.json")
[ -e "$FACTORY_DIR/backups" ] && LOCAL_PATHS+=("$FACTORY_DIR/backups")
[ -e "$FACTORY_DIR/ui" ] && LOCAL_PATHS+=("$FACTORY_DIR/ui")
WORKTREES=()
WORKTREE_DIRTY=0
if [ -d "$FACTORY_DIR/worktrees" ]; then
  LOCAL_PATHS+=("$FACTORY_DIR/worktrees")
fi
while IFS= read -r line; do
  case "$line" in
    "worktree $PROJECT_DIR/.factory/worktrees/"*)
      wt="${line#worktree }"
      if [ -d "$wt" ]; then
        WORKTREES+=("$wt")
        if [ -n "$(git -C "$wt" status --porcelain 2>/dev/null || echo UNKNOWN)" ]; then
          WORKTREE_DIRTY=$((WORKTREE_DIRTY + 1))
        fi
      fi
      ;;
  esac
done < <(git -C "$PROJECT_DIR" worktree list --porcelain 2>/dev/null || true)

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
say "Software Factory uninstall plan for $PROJECT_DIR"
if [ "$RUNTIME_MISMATCH" -eq 1 ]; then
  warn "software-factory/runtime.env points to another project ($RUNTIME_PROJECT_DIR); container cleanup will be skipped."
else
  if [ -n "$ENGINE" ]; then
    say "  Container engine: $ENGINE"
  else
    say "  Container engine: not available"
  fi
  if [ "$CONTAINER_EXISTS" -eq 1 ]; then
    if [ "$CONTAINER_MANAGED" -eq 1 ]; then
      say "  Container:        $CONTAINER_NAME$([ "$CONTAINER_RUNNING" -eq 1 ] && printf ' (running)')"
    else
      say "  Container:        $CONTAINER_NAME (NOT managed for this project; will be left alone)"
    fi
  elif [ "$ENGINE_USABLE" -eq 1 ]; then
    say "  Container:        none found ($CONTAINER_NAME)"
  else
    say "  Container:        check skipped ($CONTAINER_NAME; engine '$ENGINE' unavailable)"
  fi
  if [ "$IMAGE_EXISTS" -eq 1 ]; then
    if [ -n "$IMAGE_OTHER_USERS" ]; then
      say "  Image:            $IMAGE_NAME (in use by other containers: $IMAGE_OTHER_USERS; will be kept)"
    else
      say "  Image:            $IMAGE_NAME"
    fi
  fi
fi
if [ "$STATE_DIR_EXISTS" -eq 1 ]; then
  if [ "$STATE_DIR_RECOGNIZED" -eq 1 ]; then
    say "  State directory:  $STATE_DIR (contains credentials/logins/DB)"
  else
    say "  State directory:  $STATE_DIR (not recognized as a Software Factory state dir)"
  fi
else
  say "  State directory:  none ($STATE_DIR)"
fi
if [ "${#LOCAL_PATHS[@]}" -gt 0 ] || [ "${#WORKTREES[@]}" -gt 0 ]; then
  for path in "${LOCAL_PATHS[@]}"; do say "  Local data:       $path"; done
  for wt in "${WORKTREES[@]}"; do say "  Git worktree:     $wt"; done
  [ "$WORKTREE_DIRTY" -gt 0 ] && say "  Dirty worktrees:  $WORKTREE_DIRTY (need --force)"
else
  say "  Local data:       none in .factory"
fi
if [ "$DB_EXISTS" -eq 1 ] && [ "$DB_PROJECT_FOUND" -eq 1 ]; then
  say "  Host database:    $DB_PATH (project id '$PROJECT_ID', active runs: $DB_ACTIVE_RUNS)"
elif [ "$DB_EXISTS" -eq 1 ] && [ -n "$PROJECT_ID" ]; then
  say "  Host database:    $DB_PATH (no registration for project id '$PROJECT_ID')"
else
  say "  Host database:    no project registration found"
fi
say "  GitHub:           left untouched (issues, PRs, branches and Project board remain)"
if [ "$CLEAN_REPO" -eq 1 ]; then
  say "  Git-tracked:      .factory/project.json (git rm, staged) and exact factory lines from .gitignore"
else
  say "  Git-tracked:      kept (.factory/project.json and .gitignore); use --clean-repo to remove"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  say "Dry run complete: no files, containers or database rows changed."
  exit 0
fi

# Non-interactive without --yes cannot answer prompts.
if [ "$YES" -eq 0 ] && ! has_tty; then
  die "Interactive terminal required. Re-run with --yes (or use --dry-run)."
fi

# Decide what to remove before mutating anything.
DO_CONTAINER=0
DO_IMAGE=0
DO_STATE=0
DO_LOCAL=0
DO_DB=0

if [ "$YES" -eq 0 ]; then
  if [ "$CLEAN_REPO" -eq 0 ] && [ -f "$FACTORY_DIR/project.json" ] && git -C "$PROJECT_DIR" ls-files --error-unmatch .factory/project.json >/dev/null 2>&1; then
    if ask_confirm "Also remove tracked .factory/project.json and factory lines from .gitignore? (staged only, no commit)" "N"; then
      CLEAN_REPO=1
    fi
  fi
fi

# Container / image decisions.
if [ "$KEEP_CONTAINER" -eq 0 ]; then
  if [ "$RUNTIME_MISMATCH" -eq 0 ] && [ "$CONTAINER_EXISTS" -eq 1 ] && [ "$CONTAINER_MANAGED" -eq 1 ]; then
    if [ "$YES" -eq 1 ]; then
      if [ "$CONTAINER_RUNNING" -eq 1 ] && [ "$FORCE" -eq 0 ]; then
        warn "Container $CONTAINER_NAME is running; skipping removal (pass --force to remove it non-interactively)."
      else
        DO_CONTAINER=1
      fi
    else
      if [ "$CONTAINER_RUNNING" -eq 1 ]; then
        warn "Container $CONTAINER_NAME is running; removing it may interrupt an active run."
      fi
      if ask_confirm "Remove managed container $CONTAINER_NAME?" "N"; then
        DO_CONTAINER=1
      fi
    fi
  elif [ "$RUNTIME_MISMATCH" -eq 0 ] && [ "$CONTAINER_EXISTS" -eq 1 ] && [ "$CONTAINER_MANAGED" -eq 0 ]; then
    warn "Refusing to remove container $CONTAINER_NAME: it is not labeled as managed for $PROJECT_DIR."
  fi
  if [ "$RUNTIME_MISMATCH" -eq 0 ] && [ "$IMAGE_EXISTS" -eq 1 ] && [ -z "$IMAGE_OTHER_USERS" ]; then
    if [ "$YES" -eq 1 ]; then
      if [ "$CONTAINER_RUNNING" -eq 1 ] && [ "$CONTAINER_EXISTS" -eq 1 ] && [ "$DO_CONTAINER" -eq 0 ]; then
        warn "Image $IMAGE_NAME is still used by the running container; skipping image removal."
      else
        DO_IMAGE=1
      fi
    else
      if ask_confirm "Remove local image $IMAGE_NAME?" "N"; then
        DO_IMAGE=1
      fi
    fi
  fi
  if [ "$DO_IMAGE" -eq 1 ] && [ "$CONTAINER_EXISTS" -eq 1 ] && [ "$DO_CONTAINER" -eq 0 ]; then
    warn "Image $IMAGE_NAME is still used by container $CONTAINER_NAME; skipping image removal."
    DO_IMAGE=0
  fi
fi

# State directory decision.
if [ "$KEEP_STATE" -eq 0 ] && [ "$STATE_DIR_EXISTS" -eq 1 ]; then
  if [ "$STATE_DIR_RECOGNIZED" -eq 0 ] && [ "$FORCE" -eq 0 ]; then
    warn "$STATE_DIR does not look like a Software Factory state directory; skipping (pass --force to remove)."
  elif [ "$YES" -eq 1 ]; then
    DO_STATE=1
  else
    warn "$STATE_DIR contains local credentials/logins/DB (including .env API keys and software-factory/home)."
    if ask_confirm "Delete $STATE_DIR permanently?" "N"; then
      DO_STATE=1
    fi
  fi
fi

# Local .factory data decision.
if [ "$KEEP_LOCAL" -eq 0 ] && { [ "${#LOCAL_PATHS[@]}" -gt 0 ] || [ "${#WORKTREES[@]}" -gt 0 ]; }; then
  if [ "$WORKTREE_DIRTY" -gt 0 ] && [ "$FORCE" -eq 0 ]; then
    if [ "$YES" -eq 0 ]; then
      warn "$WORKTREE_DIRTY worktree(s) contain uncommitted changes; they will be skipped unless --force is passed."
    else
      warn "$WORKTREE_DIRTY worktree(s) contain uncommitted changes; they will be skipped (pass --force to remove them)."
    fi
  fi
  if [ "$YES" -eq 1 ]; then
    DO_LOCAL=1
  else
    if ask_confirm "Delete local .factory data and clean worktrees?" "N"; then
      DO_LOCAL=1
    fi
  fi
fi

# Host database registration decision.
if [ "$KEEP_DB" -eq 0 ] && [ "$DB_EXISTS" -eq 1 ] && [ "$DB_PROJECT_FOUND" -eq 1 ]; then
  if [ "$DB_ACTIVE_RUNS" -gt 0 ] && [ "$FORCE" -eq 0 ]; then
    warn "Project '$PROJECT_ID' has $DB_ACTIVE_RUNS active run(s); skipping database cleanup (stop workers and pass --force to remove)."
  elif [ "$YES" -eq 1 ]; then
    DO_DB=1
  else
    warn "The host factory database ($DB_PATH) may include active worker processes; stop them before continuing."
    if ask_confirm "Remove project '$PROJECT_ID' registration and its runs from $DB_PATH?" "N"; then
      DO_DB=1
    fi
  fi
fi

REMOVED=()
SKIPPED=()

# ---------------------------------------------------------------------------
# Execute
# ---------------------------------------------------------------------------
if [ "$DO_CONTAINER" -eq 1 ]; then
  info "Removing container $CONTAINER_NAME..."
  if "$ENGINE" rm -f "$CONTAINER_NAME" >/dev/null; then
    REMOVED+=("container:$CONTAINER_NAME")
  else
    warn "Failed to remove container $CONTAINER_NAME"
    SKIPPED+=("container:$CONTAINER_NAME")
  fi
fi

if [ "$DO_IMAGE" -eq 1 ]; then
  info "Removing image $IMAGE_NAME..."
  if "$ENGINE" image rm "$IMAGE_NAME" >/dev/null 2>&1; then
    REMOVED+=("image:$IMAGE_NAME")
  else
    warn "Could not remove image $IMAGE_NAME (it may be in use or already gone)"
    SKIPPED+=("image:$IMAGE_NAME")
  fi
fi

safe_remove_path() {
  local target="$1"
  [ -n "$target" ] || die "Refusing to remove an empty path"
  case "$target" in
    "$PROJECT_DIR"/*) ;;
    *) die "Refusing to remove a path outside the project: $target" ;;
  esac
  [ "$target" != "$PROJECT_DIR" ] || die "Refusing to remove the project directory"
  if [ -L "$target" ] || [ -f "$target" ]; then
    rm -f -- "$target"
  else
    rm -rf -- "$target"
  fi
}

if [ "$DO_STATE" -eq 1 ]; then
  info "Deleting state directory $STATE_DIR..."
  safe_remove_path "$STATE_DIR"
  REMOVED+=("state:$STATE_DIR")
fi

if [ "$DO_LOCAL" -eq 1 ]; then
  # Remove worktrees through Git first so their metadata is updated cleanly.
  if [ "${#WORKTREES[@]}" -gt 0 ]; then
    for wt in "${WORKTREES[@]}"; do
      dirty=0
      if [ -n "$(git -C "$wt" status --porcelain 2>/dev/null || echo UNKNOWN)" ]; then dirty=1; fi
      if [ "$dirty" -eq 1 ] && [ "$FORCE" -eq 0 ]; then
        warn "Skipping dirty worktree $wt (commit/stash its changes or pass --force)"
        SKIPPED+=("worktree:$wt")
        continue
      fi
      if git -C "$PROJECT_DIR" worktree remove --force "$wt" >/dev/null 2>&1; then
        REMOVED+=("worktree:$wt")
      else
        warn "Could not remove worktree $wt"
        SKIPPED+=("worktree:$wt")
      fi
    done
  fi
  git -C "$PROJECT_DIR" worktree prune >/dev/null 2>&1 || true
  for path in "$FACTORY_DIR/local.json" "$FACTORY_DIR/backups" "$FACTORY_DIR/ui"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      safe_remove_path "$path"
      REMOVED+=("local:$path")
    fi
  done
  if [ -d "$FACTORY_DIR/worktrees" ]; then
    if [ -z "$(ls -A "$FACTORY_DIR/worktrees" 2>/dev/null || true)" ]; then
      rmdir "$FACTORY_DIR/worktrees" && REMOVED+=("local:$FACTORY_DIR/worktrees")
    else
      warn "Keeping $FACTORY_DIR/worktrees because it still contains files"
      SKIPPED+=("local:$FACTORY_DIR/worktrees")
    fi
  fi
fi

if [ "$DO_DB" -eq 1 ]; then
  info "Removing project '$PROJECT_ID' from $DB_PATH..."
  escaped_id="${PROJECT_ID//\'/\'\'}"
  changes="$(run_sql_write "$DB_PATH" "DELETE FROM projects WHERE id = '$escaped_id';" | head -n 1 | tr -dc '0-9')"
  if [ "${changes:-0}" -ge 1 ]; then
    REMOVED+=("db:$PROJECT_ID")
  else
    warn "Could not delete project '$PROJECT_ID' from $DB_PATH (is another factory process holding the database?)"
    SKIPPED+=("db:$PROJECT_ID")
  fi
fi

if [ "$CLEAN_REPO" -eq 1 ]; then
  if [ -f "$FACTORY_DIR/project.json" ]; then
    if git -C "$PROJECT_DIR" ls-files --error-unmatch .factory/project.json >/dev/null 2>&1; then
      if git -C "$PROJECT_DIR" rm -- .factory/project.json >/dev/null 2>&1; then
        REMOVED+=("git:.factory/project.json")
      else
        warn "Could not git rm .factory/project.json"
        SKIPPED+=("git:.factory/project.json")
      fi
    else
      safe_remove_path "$FACTORY_DIR/project.json"
      REMOVED+=("file:.factory/project.json")
    fi
  fi
  GITIGNORE="$PROJECT_DIR/.gitignore"
  if [ -f "$GITIGNORE" ]; then
    tmp_gitignore="$(mktemp "$PROJECT_DIR/.gitignore.factory-uninstall.XXXXXX")"
    awk '
      $0 == "/software-factory/" || $0 == ".factory/local.json" || $0 == ".factory/backups/" || $0 == ".factory/worktrees/" || $0 == ".factory/ui/" { next }
      { print }
    ' "$GITIGNORE" > "$tmp_gitignore"
    if cmp -s "$GITIGNORE" "$tmp_gitignore"; then
      rm -f -- "$tmp_gitignore"
    else
      mv "$tmp_gitignore" "$GITIGNORE"
      REMOVED+=("gitignore:factory entries")
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------
say ""
if [ "${#REMOVED[@]}" -gt 0 ]; then
  say "Removed:"
  for entry in "${REMOVED[@]}"; do say "  - $entry"; done
fi
if [ "${#SKIPPED[@]}" -gt 0 ]; then
  say "Skipped or left in place:"
  for entry in "${SKIPPED[@]}"; do say "  - $entry"; done
fi
if [ "${#REMOVED[@]}" -eq 0 ] && [ "${#SKIPPED[@]}" -eq 0 ]; then
  say "Nothing was removed."
fi
say "GitHub was not touched: issues, pull requests, branches and the Project board remain online."
say "The Software Factory source checkout was not touched."
if [ "$CLEAN_REPO" -eq 1 ]; then
  say "Tracked changes are staged only: review with 'git status' and commit them yourself."
fi
printf '[factory-uninstall] Done.\n' >&2
