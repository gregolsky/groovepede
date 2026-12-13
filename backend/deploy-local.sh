#!/usr/bin/env bash
# The on-Pi half of a deploy. Runs IN the stable runtime directory (the one
# holding .env and data/), never in a git checkout.
#
# Shared deliberately by both deploy paths so they can't drift apart:
#   - deploy.sh          — push from a dev machine over SSH
#   - ansible/site.yml   — pull, triggered by ntfy (see ansible/pull-deploy.sh)
#
# Everything here is idempotent. TLS ends at Cloudflare (the stack is reached
# only through the tunnel service), so there is no certificate to manage.
#
# Usage:  ./deploy-local.sh

set -euo pipefail
cd "$(dirname "$0")"

[ -f .env ] || { echo "ERROR: .env not found in $(pwd)" >&2; exit 1; }

envval() { grep "^$1=" .env | head -1 | sed -E "s/^$1=//; s/[\" \r]//g"; }
DOMAIN=$(envval DOMAIN)
[ -n "$DOMAIN" ] || { echo "ERROR: DOMAIN is empty in .env" >&2; exit 1; }
[ -n "$(envval TUNNEL_TOKEN)" ] || { echo "ERROR: TUNNEL_TOKEN is empty in .env" >&2; exit 1; }

# ── Build + start ───────────────────────────────────────────────────────────
echo "→ Building and starting…"
# GIT_SHA surfaces in /healthz so a deploy can confirm THIS build went live,
# rather than just that some server answered.
GIT_SHA="${GIT_SHA:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}"
export GIT_SHA
# --remove-orphans: services dropped from docker-compose.yml (certbot,
# fail2ban) would otherwise keep running.
docker compose up -d --build --remove-orphans

# nginx's config is bind-mounted, so compose sees no change
# to the service definition and leaves those containers running — a config-only
# deploy would silently not take effect. (nginx additionally renders
# app.conf.template through envsubst at container START, so `nginx -s reload`
# alone would not pick up template edits.) Hash the config trees and recreate
# only when they actually changed, to keep the usual deploy downtime-free.
CONF_HASH=$(cat $(find nginx -type f | sort) | md5sum | cut -d' ' -f1)
# Kept in $HOME, not in the deploy tree: data/ is owned by the container uid
# (PUID, 0700 in places) so this user can't write there, and everything else in
# the runtime dir is wiped by the rsync --delete on the next deploy.
STAMP="$HOME/.gp-deploy-config-hash"
if [ ! -f "$STAMP" ] || [ "$CONF_HASH" != "$(cat "$STAMP")" ]; then
  echo "→ nginx config changed — recreating nginx…"
  docker compose up -d --force-recreate nginx
  # Non-fatal: a missing stamp only costs an extra recreate next deploy.
  printf '%s' "$CONF_HASH" > "$STAMP" || echo "   (could not write $STAMP — will recreate again next time)"
fi

echo "--- status ---"
docker compose ps

echo "--- health ---"
ok=false
for _ in $(seq 1 15); do
  # From inside nginx: nothing is published on the host any more.
  if docker compose exec -T nginx wget -qO- http://127.0.0.1:8080/healthz; then
    echo; ok=true; break
  fi
  sleep 2
done

if ! $ok; then
  echo "ERROR: health check never passed after deploy" >&2
  docker compose ps >&2
  docker compose logs --tail=30 nginx >&2
  exit 1
fi

if docker compose ps --format '{{.Names}} {{.State}}' | grep -qi restarting; then
  echo "ERROR: a container is stuck restarting" >&2
  docker compose ps >&2
  exit 1
fi

echo "✓ Deploy complete (commit ${GIT_SHA})."
