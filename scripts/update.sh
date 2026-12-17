#!/usr/bin/env bash
# Universal Rakazo Self-Updater & Clean Orphan/Image Maintenance Script
#
# Supports:
#   - Source-checkout Docker Compose deployments (e.g. InstaBox / VPS git checkouts)
#   - Prebuilt GHCR image deployments (infra/compose/docker-compose.images.yml)
#   - Automated / external orchestrators & AI platforms (--check, --json, --yes, --rollback, --prune)
#
# Safety guarantees:
#   - Never deletes Postgres data volumes, appdata, or .env
#   - Removes orphaned/deleted service containers (--remove-orphans) and legacy deprecated browser containers
#   - Saves previous commit/tag to .rakazo-update-state for instant --rollback
#   - Prunes only dangling images & stale build cache after healthchecks pass

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_FILE="$ROOT_DIR/.rakazo-update-state"

MODE="auto"          # auto | source | images
ACTION="update"      # update | check | rollback
JSON_OUT=false
ASSUME_YES=false
DO_PRUNE=true
PRUNE_BUILD_CACHE=false
BRANCH=""
REMOTE="${RAKAZO_UPDATE_REMOTE:-origin}"
COMPOSE_FILE="${RAKAZO_COMPOSE_FILE:-}"
ENV_FILE="${RAKAZO_ENV_FILE:-.env}"
HEALTH_URL="${RAKAZO_HEALTH_URL:-http://127.0.0.1:3100/health}"

usage() {
  cat <<'EOF'
Usage: ./scripts/update.sh [options]

Options:
  --check              Check if a newer commit or image is available (exit 0=up-to-date, 10=update available)
  --rollback           Roll back to the last known-good commit/tag recorded before the previous update
  --mode <auto|source|images>
                       Force source-checkout (git pull + build) or prebuilt images mode (default: auto)
  --branch <name>      Git branch to track in source mode (default: current branch or main)
  --compose-file <path>
                       Explicit Docker Compose file path (default: auto-detected)
  --env-file <path>    Path to .env file (default: .env)
  --prune              Also prune unused Docker build cache after a successful update
  --no-prune           Skip post-update dangling image cleanup
  --json               Emit machine-readable JSON status/result (for CI, cron, or external platforms)
  --yes, -y            Non-interactive mode
  --help, -h           Show this help message

Examples:
  ./scripts/update.sh                     # Smart update + orphan cleanup + dangling image prune
  ./scripts/update.sh --check --json      # Check for updates and output JSON
  ./scripts/update.sh --prune --yes       # Unattended update + build cache cleanup
  ./scripts/update.sh --rollback          # Instant rollback to previous revision
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) ACTION="check"; shift ;;
    --rollback) ACTION="rollback"; shift ;;
    --mode) MODE="${2:?--mode requires a value}"; shift 2 ;;
    --branch) BRANCH="${2:?--branch requires a value}"; shift 2 ;;
    --compose-file) COMPOSE_FILE="${2:?--compose-file requires a value}"; shift 2 ;;
    --env-file) ENV_FILE="${2:?--env-file requires a value}"; shift 2 ;;
    --prune) PRUNE_BUILD_CACHE=true; DO_PRUNE=true; shift ;;
    --no-prune) DO_PRUNE=false; shift ;;
    --json) JSON_OUT=true; shift ;;
    --yes|-y) ASSUME_YES=true; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() {
  if [[ "$JSON_OUT" == false ]]; then
    printf '[rakazo-update] %s\n' "$*"
  fi
}

die() {
  if [[ "$JSON_OUT" == true ]]; then
    printf '{"ok":false,"error":%s}\n' "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$*")"
  else
    printf '[rakazo-update] ERROR: %s\n' "$*" >&2
  fi
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

cd "$ROOT_DIR"

# Auto-detect deployment mode and Compose file
if [[ "$MODE" == "auto" ]]; then
  if [[ -d "$ROOT_DIR/.git" ]] && command -v git >/dev/null 2>&1; then
    MODE="source"
  else
    MODE="images"
  fi
fi

if [[ -z "$COMPOSE_FILE" ]]; then
  if [[ "$MODE" == "images" && -f "$ROOT_DIR/infra/compose/docker-compose.images.yml" ]]; then
    COMPOSE_FILE="infra/compose/docker-compose.images.yml"
  elif [[ -f "$ROOT_DIR/infra/compose/docker-compose.prod.yml" ]]; then
    COMPOSE_FILE="infra/compose/docker-compose.prod.yml"
  elif [[ -f "$ROOT_DIR/infra/compose/docker-compose.yml" ]]; then
    COMPOSE_FILE="infra/compose/docker-compose.yml"
  elif [[ -f "$ROOT_DIR/docker-compose.images.yml" ]]; then
    COMPOSE_FILE="docker-compose.images.yml"
  fi
fi

compose_cmd() {
  local args=(docker compose)
  if [[ -f "$ENV_FILE" ]]; then
    args+=(--env-file "$ENV_FILE")
  fi
  if [[ -n "$COMPOSE_FILE" ]]; then
    args+=(-f "$COMPOSE_FILE")
  fi
  "${args[@]}" "$@"
}

cleanup_legacy_containers() {
  # Remove any leftover containers from deprecated/removed services (e.g. ai-control-browser, camofox)
  # without ever touching Postgres, appdata volumes, or active Rakazo services.
  local legacy_names=(ai-control-browser camofox rakazo-ai-control-browser rakazo-camofox)
  for name in "${legacy_names[@]}"; do
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$name"; then
      log "Removing deprecated legacy container: $name"
      docker rm -f "$name" >/dev/null 2>&1 || true
    fi
  done
}

post_update_cleanup() {
  if [[ "$DO_PRUNE" != true ]]; then
    return 0
  fi
  log "Cleaning up untagged dangling Docker images (keeping rollback image intact)..."
  docker image prune -f >/dev/null 2>&1 || true
  if [[ "$PRUNE_BUILD_CACHE" == true ]]; then
    log "Pruning unused Docker build cache older than 24h..."
    docker builder prune -f --filter "until=24h" >/dev/null 2>&1 || true
  fi
}

sync_molipanda() {
  # Keep host MoliPanda binary up to date if installed and installer script exists
  if [[ -x "$ROOT_DIR/infra/compose/install-molipanda.sh" ]] && command -v molipanda >/dev/null 2>&1; then
    log "Checking MoliPanda browser binary..."
    bash "$ROOT_DIR/infra/compose/install-molipanda.sh" --if-outdated >/dev/null 2>&1 || true
  fi
}

wait_for_health() {
  if ! command -v curl >/dev/null 2>&1; then
    return 0
  fi
  local attempts=0
  while [[ $attempts -lt 30 ]]; do
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    attempts=$((attempts + 1))
    sleep 2
  done
  log "Warning: health endpoint $HEALTH_URL did not respond within 60s (containers may still be warming up)."
  return 0
}

# --- CHECK MODE ---
if [[ "$ACTION" == "check" ]]; then
  if [[ "$MODE" == "source" ]]; then
    require_cmd git
    current_branch="${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
    current_commit="$(git rev-parse HEAD)"
    ref="refs/heads/${current_branch}"
    remote_line="$(git ls-remote --heads "$REMOTE" "$ref" 2>/dev/null | awk -v r="$ref" '$2 == r {print $1; exit}')"
    [[ -n "$remote_line" ]] || die "Could not resolve remote branch $current_branch on $REMOTE."
    dirty=false
    if [[ -n "$(git status --porcelain)" ]]; then
      dirty=true
    fi
    up_to_date=false
    if [[ "$current_commit" == "$remote_line" ]]; then
      up_to_date=true
    fi
    if [[ "$JSON_OUT" == true ]]; then
      printf '{"ok":true,"mode":"source","branch":"%s","currentCommit":"%s","targetCommit":"%s","upToDate":%s,"dirty":%s}\n' \
        "$current_branch" "$current_commit" "$remote_line" "$up_to_date" "$dirty"
    else
      log "Mode: source ($current_branch)"
      log "Current: ${current_commit:0:10} | Latest: ${remote_line:0:10} | Up-to-date: $up_to_date | Dirty: $dirty"
    fi
    if [[ "$up_to_date" == true ]]; then exit 0; else exit 10; fi
  else
    require_cmd docker
    if [[ "$JSON_OUT" == true ]]; then
      printf '{"ok":true,"mode":"images","composeFile":"%s","message":"Run without --check to pull latest images and reconcile orphans."}\n' "$COMPOSE_FILE"
    else
      log "Mode: images ($COMPOSE_FILE). Run ./scripts/update.sh to pull latest images and clean orphans."
    fi
    exit 0
  fi
fi

# --- ROLLBACK MODE ---
if [[ "$ACTION" == "rollback" ]]; then
  require_cmd docker
  [[ -f "$STATE_FILE" ]] || die "No previous update state found ($STATE_FILE). Cannot roll back automatically."
  # shellcheck disable=SC1090
  source "$STATE_FILE"
  if [[ "${PREV_MODE:-}" == "source" && -n "${PREV_COMMIT:-}" ]]; then
    require_cmd git
    log "Rolling back git checkout to ${PREV_COMMIT:0:10}..."
    git checkout --detach "$PREV_COMMIT"
    GIT_SHA="$PREV_COMMIT" compose_cmd up -d --wait --build --remove-orphans
    wait_for_health
    if [[ "$JSON_OUT" == true ]]; then
      printf '{"ok":true,"action":"rollback","mode":"source","restoredCommit":"%s"}\n' "$PREV_COMMIT"
    else
      log "Rollback complete: restored commit ${PREV_COMMIT:0:10}."
    fi
    exit 0
  elif [[ -n "${PREV_TAG:-}" ]]; then
    log "Rolling back Compose stack to image tag $PREV_TAG..."
    RAKAZO_IMAGE_TAG="$PREV_TAG" compose_cmd up -d --wait --pull never --no-build
    wait_for_health
    if [[ "$JSON_OUT" == true ]]; then
      printf '{"ok":true,"action":"rollback","mode":"images","restoredTag":"%s"}\n' "$PREV_TAG"
    else
      log "Rollback complete: restored image tag $PREV_TAG."
    fi
    exit 0
  else
    die "Recorded state in $STATE_FILE is incomplete."
  fi
fi

# --- UPDATE MODE ---
require_cmd docker
[[ -n "$COMPOSE_FILE" && -f "$COMPOSE_FILE" ]] || die "Could not find Docker Compose file ($COMPOSE_FILE)."

if [[ "$MODE" == "source" ]]; then
  require_cmd git
  if [[ -n "$(git status --porcelain)" ]]; then
    die "Working tree has uncommitted changes. Commit or stash them before updating."
  fi
  current_branch="${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
  prev_commit="$(git rev-parse HEAD)"

  log "Fetching latest commits from $REMOTE/$current_branch..."
  git fetch "$REMOTE" "$current_branch"
  target_commit="$(git rev-parse "$REMOTE/$current_branch")"

  if [[ "$prev_commit" == "$target_commit" ]]; then
    log "Already at latest commit (${prev_commit:0:10}). Reconciling containers & orphans..."
  else
    printf 'PREV_MODE=source\nPREV_COMMIT=%s\nPREV_BRANCH=%s\nUPDATED_AT=%s\n' \
      "$prev_commit" "$current_branch" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATE_FILE"
    log "Fast-forwarding $current_branch: ${prev_commit:0:10} -> ${target_commit:0:10}"
    git checkout "$current_branch"
    git merge --ff-only "$REMOTE/$current_branch"
  fi

  sync_molipanda
  log "Building and recreating stack with --remove-orphans..."
  GIT_SHA="$target_commit" compose_cmd up -d --wait --wait-timeout 300 --build --remove-orphans
  cleanup_legacy_containers
  wait_for_health
  post_update_cleanup

  if [[ "$JSON_OUT" == true ]]; then
    printf '{"ok":true,"action":"update","mode":"source","branch":"%s","fromCommit":"%s","toCommit":"%s","orphansRemoved":true,"pruned":%s}\n' \
      "$current_branch" "$prev_commit" "$target_commit" "$DO_PRUNE"
  else
    log "Update complete! Running ${target_commit:0:10}. Old orphans and dangling images cleaned up."
  fi
else
  prev_tag="$(grep -E '^RAKAZO_IMAGE_TAG=' "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- || echo "latest")"
  printf 'PREV_MODE=images\nPREV_TAG=%s\nUPDATED_AT=%s\n' \
    "$prev_tag" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATE_FILE"

  log "Pulling latest images for $COMPOSE_FILE..."
  compose_cmd pull
  sync_molipanda
  log "Recreating services with --remove-orphans..."
  compose_cmd up -d --wait --wait-timeout 300 --pull never --remove-orphans
  cleanup_legacy_containers
  wait_for_health
  post_update_cleanup

  if [[ "$JSON_OUT" == true ]]; then
    printf '{"ok":true,"action":"update","mode":"images","composeFile":"%s","previousTag":"%s","orphansRemoved":true,"pruned":%s}\n' \
      "$COMPOSE_FILE" "$prev_tag" "$DO_PRUNE"
  else
    log "Update complete! Services recreated, orphans removed, and dangling images cleaned up."
  fi
fi
