#!/usr/bin/env bash
# Deploy the self-hosted resolver to a Raspberry Pi over SSH.
#
# Rsyncs this stack to the Pi, then builds and starts the containers there.
# The Pi's .env is NOT synced: it holds TUNNEL_TOKEN, a secret that lives only
# on the Pi. Edit it there.
#
# Config is read from a git-ignored deploy.env (copy deploy.env.example), and
# any CLI arg overrides it. So you can just run `./deploy.sh` once configured.
#
# Usage:
#   ./deploy.sh [user@host] [remote-dir]
#
# Examples:
#   cp deploy.env.example deploy.env   # set PI_SSH_TARGET, then:
#   ./deploy.sh
#   ./deploy.sh you@192.168.1.123            # override target ad-hoc
#
# Prereqs: ssh + rsync locally; docker + docker compose on the Pi; a filled-in
# .env on the Pi (DOMAIN, GP_PUBLIC_KEY, TUNNEL_TOKEN, …).

set -euo pipefail
cd "$(dirname "$0")"

usage() { echo "Usage: $0 [user@host] [remote-dir]   (or set PI_SSH_TARGET in deploy.env)" >&2; exit 1; }

# ── Config: load deploy.env (git-ignored), CLI args override ────────────────
[ -f deploy.env ] && { set -a; . ./deploy.env; set +a; }

POSITIONAL=()
for a in "$@"; do
  case "$a" in
    -*)        echo "unknown flag: $a" >&2; usage ;;
    *)         POSITIONAL+=("$a") ;;
  esac
done
TARGET="${POSITIONAL[0]:-${PI_SSH_TARGET:-}}"
REMOTE_DIR="${POSITIONAL[1]:-${PI_REMOTE_DIR:-groovepede-resolver}}"
[ -n "$TARGET" ] || { echo "ERROR: no SSH target — set PI_SSH_TARGET in deploy.env or pass user@host" >&2; usage; }

# ── Preconditions ───────────────────────────────────────────────────────────
command -v rsync >/dev/null || { echo "ERROR: rsync not found locally" >&2; exit 1; }

# ── One shared SSH connection so you authenticate ONCE, not per command ──────
# Without this, each ssh/rsync opens its own session → a password prompt each.
# ControlMaster reuses a single connection for every call below.
SSH_CTRL="${TMPDIR:-/tmp}/gp-deploy-$(printf '%s' "$TARGET" | tr -c 'A-Za-z0-9' _).sock"
SSH_OPTS=(-o ControlMaster=auto -o ControlPath="$SSH_CTRL" -o ControlPersist=120)
RSYNC_SSH="ssh -o ControlMaster=auto -o ControlPath=$SSH_CTRL -o ControlPersist=120"
trap 'ssh -o ControlPath="$SSH_CTRL" -O exit "$TARGET" 2>/dev/null || true' EXIT
echo "→ Opening SSH connection (enter your password/passphrase once if prompted)…"
ssh "${SSH_OPTS[@]}" "$TARGET" true

echo "→ Target:     $TARGET"
echo "→ Remote dir: $REMOTE_DIR"

# ── Sync ────────────────────────────────────────────────────────────────────
echo "→ Syncing files…"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p '$REMOTE_DIR/backend'"

# --delete keeps the remote in sync, but 'data/' (logs) and the Pi's own .env
# are excluded so they are neither transferred nor deleted. deploy.env is
# deploy-only (holds the SSH target) and must not land on the Pi.
rsync -az --delete -e "$RSYNC_SSH" \
  --exclude 'data/' --exclude '.env' --exclude '.git' --exclude 'deploy.env' \
  ./ "$TARGET:$REMOTE_DIR/backend/"

# Mirrors the repo layout: this directory holds what backend/ holds. It was
# called resolver/ until 2026-08-15; the compose project name is pinned in
# docker-compose.yml so the rename didn't change any container names.
REMOTE_PI="$REMOTE_DIR/backend"

# ── Everything on-Pi is deploy-local.sh's job ────────────────────────────────
# Build/start and the health check live in that one script so the push path (here) and the pull path
# (ansible/site.yml, triggered by ntfy) can't drift apart. It runs in the stable
# runtime directory, which is exactly where we just rsynced.
GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)

echo "→ Deploying on the Pi…"
ssh "${SSH_OPTS[@]}" "$TARGET" "cd '$REMOTE_PI' && chmod +x deploy-local.sh && GIT_SHA='$GIT_SHA' ./deploy-local.sh"

echo
echo "✓ Deployed to $TARGET."
