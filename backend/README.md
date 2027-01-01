# Groovepede Resolver — self-hosted (Raspberry Pi / arm64)

A small Docker Compose stack that fetches a pasted album page server-side
(browsers can't — CORS), extracts `{title, artist, cover, year}` with a small
per-service routine, and looks up the exact album on the two services with a
free keyless search API (Deezer, Apple/iTunes) to rebuild cross-service links.
Runs on a home Raspberry Pi (arm64) behind a Cloudflare Tunnel: no open ports
on the router, TLS at Cloudflare's edge.

Odesli's public API — what this resolver proxied wholesale until 2026-08 — was
deprecated (`401 PUBLIC_API_ACCESS_DEPRECATED`); see `resolver-core.mjs`'s
top-of-file comment and git history for the retired proxy code.

`resolver-core.mjs` is the entry point: the request handlers and the shared
request pipeline, re-exporting the rest — `auth.mjs` (ECDSA token verification,
CORS), `upstream.mjs` (bounded upstream fetches, redirects), `extractors.mjs`
(host allowlist, per-service extraction) and `crosslink.mjs` (cross-service
links). `tag-queue.mjs` looks up genre tags in the background (below).
`server.mjs` is the node:http + node:sqlite adapter around it. The
Dockerfile copies every non-test `.mjs`, so a new module needs no Dockerfile
change.

## Architecture

```
Browser (HTTPS, signed x-gp-token)
  → Cloudflare edge (TLS · security rules · DDoS)
  → cloudflared  (outbound-only tunnel, the stack's only way in)
  → nginx  (:8080, plain HTTP, internal only)
      · per-IP rate limiting (limit_req) on the real client IP
  → resolver  (node:http, internal-only :8787)
      · ECDSA token verify · host allowlist · CORS
      · SQLite cache (node:sqlite, /data/cache.db)
  → the pasted album's own service (page fetch + extraction)
  → Deezer / Apple (free keyless search, cross-service links)
  → MusicBrainz (genre tags, one queued request at a time)
```

Three containers: `resolver` (Node), `nginx`, `tunnel` (cloudflared). Nothing is
published on the host.

## Prerequisites

- A Raspberry Pi (or any arm64/amd64 host) with **Docker** + **Docker Compose v2**.
- A domain on **Cloudflare** (free plan) and a **tunnel** created in its dashboard.
  The resolver's hostname must be a **first-level** subdomain (`api-x.example.com`,
  not `api.x.example.com`): the free edge certificate doesn't cover deeper names.
- The **`GP_PUBLIC_KEY`** from your key pair (`make keygen`).

## Setup

1. Cloudflare dashboard → create a tunnel (cloudflared) and add the route
   `$DOMAIN` → `http://nginx:8080`. Cloudflare creates the DNS record.
2. On the Pi:

```bash
cd backend
cp .env.example .env && chmod 600 .env
#   edit .env: DOMAIN, TUNNEL_TOKEN (secret, never in the repo), GP_PUBLIC_KEY
docker compose up -d
curl https://$DOMAIN/healthz          # → {"ok":true,...} through Cloudflare
```

nginx takes the client IP from `CF-Connecting-IP` only when the connection comes
from cloudflared's fixed address (`172.31.253.2`, set in `docker-compose.yml`), so
rate limits and logs see real clients and nobody else can forge the header.

## Deploy to the Pi

Two paths, both ending in the same script:

| Path | Trigger | Use |
|---|---|---|
| **push** — `deploy.sh` | you, over SSH | emergencies, working offline from CI |
| **pull** — `ansible/pull-deploy.sh` | CI → ntfy.sh → the Pi | routine deploys of `backend/**` |

Both rsync sources into the runtime directory and then run **`deploy-local.sh`**,
which owns everything that touches live state: `docker compose up -d --build`
and the health check. That logic lives in exactly one file on purpose — a second
copy of it in Ansible YAML is how it would silently drift.

### Push deploy

`deploy.sh` rsyncs this stack (plus the shared `resolver-core.mjs`) to the Pi and
builds/starts the containers over SSH.

```bash
cp deploy.env.example deploy.env      # set PI_SSH_TARGET (e.g. you@192.168.1.123)
./deploy.sh                           # deploys to ~/groovepede-resolver
```

- Config (`PI_SSH_TARGET`, `PI_REMOTE_DIR`) is read from the git-ignored `deploy.env`;
  a CLI arg overrides it: `./deploy.sh pi@10.0.0.5`.
- The Pi's `.env` is **not** synced (it holds `TUNNEL_TOKEN`); edit it on the Pi.
- The Pi's `./data/` (nginx logs) and the `resolver-cache` volume are never
  overwritten by a redeploy.

> **Runtime directory renamed (2026-08-15):** it is
> `~/groovepede-resolver/backend`, matching `backend/` in the repo. It was
> `resolver/` before (and `resolver-pi/` before that).
>
> The compose project name is now pinned to `groovepede-resolver` in
> `docker-compose.yml`, so container names no longer follow the directory name.
> That matters when renaming: without it, compose treats the new path as a new
> project, the old containers keep running and holding the published ports, and
> the new stack cannot bind them. To move the directory:
> ```bash
> cd ~/groovepede-resolver/resolver          # the OLD path
> docker compose down                        # stop the old project first
> mv ~/groovepede-resolver/resolver ~/groovepede-resolver/backend
> cd ~/groovepede-resolver/backend && ./deploy-local.sh
> ```
> State that matters (nginx logs) is bind-mounted under `./data`, so moving the
> directory moves it. The one named volume, `resolver-cache`, needs no migrating:
> the pinned project name keeps it, and it can be rebuilt.
>
> `./data/nginx-logs` must be writable by the nginx uid; on a fresh Pi:
> ```bash
> sudo install -d -o 10001 -g 10001 ~/groovepede-resolver/backend/data/nginx-logs
> ```

Prereqs on the Pi: Docker + Docker Compose and a filled-in `.env` (see Setup).
Neither `.env` nor `deploy.env` is synced.

## Point the PWA at your Pi

Build the PWA with `RESOLVER_BASE` set to your Pi's hostname instead of the AWS edge.
In `src/js/config.js` (or via a build-time override):

```js
export const RESOLVER_BASE = 'https://pi.example.com';
```

The path (`/v1/album`) and the signed `x-gp-token` header are unchanged, and the
private key stays the same (`VITE_GP_PRIVATE_KEY`) — the Pi verifies with the matching
`GP_PUBLIC_KEY`.

### Pull deploys (ntfy.sh + ansible-pull)

The Pi sits behind a home router with no inbound SSH, so CI can't push to it.
Instead, a push to `main` touching `backend/**` runs
`.github/workflows/deploy-backend.yml`, which publishes to a **secret ntfy.sh
topic**. An `ntfy` client on the Pi reacts by running
`backend/ansible/pull-deploy.sh`, which `ansible-pull`s this repo and applies
`backend/ansible/site.yml`. CI then polls `/healthz` until it reports the
commit it just pushed — a plain `{"ok":true}` would also come back from the
*old* build, so matching `commit` is what actually proves the deploy landed.

**The checkout is deliberately not the runtime directory.** `ansible-pull`
resets its checkout on every run; if `.env` and `data/` lived inside it, a
routine pull would wipe the tunnel token and the logs. So the checkout
goes to `~/.ansible-pull/groovepede` and the playbook only ever rsyncs *out of*
it into `~/groovepede-resolver/backend`, excluding `data/` and `.env`.

One-time setup on the Pi (already done on the live one):

```bash
sudo apt install ansible ntfy
sudo install -d -m 0755 /etc/ntfy
sudo tee /etc/ntfy/client.yml >/dev/null <<'YAML'
default-host: https://ntfy.sh
subscribe:
  - topic: <the same secret value as the NTFY_DEPLOY_TOPIC repo secret>
    command: 'curl -fsS https://raw.githubusercontent.com/gregolsky/groovepede/main/backend/ansible/pull-deploy.sh | bash'
YAML
sudo chown "$USER:$USER" /etc/ntfy/client.yml
sudo chmod 600 /etc/ntfy/client.yml     # the topic IS the credential

# The packaged unit runs as _ntfy, which has no docker access and the wrong
# HOME, so the deploy would fail. Run it as the account that already does
# push-deploys and already owns the runtime dir — adding _ntfy to the docker
# group would instead create a second root-equivalent account.
sudo install -d -m 0755 /etc/systemd/system/ntfy-client.service.d
sudo tee /etc/systemd/system/ntfy-client.service.d/override.conf >/dev/null <<CONF
[Service]
User=$USER
Group=$USER
CONF
sudo systemctl daemon-reload
sudo systemctl enable --now ntfy-client
```

Security notes, since the topic is the only thing guarding this:

- **The command is a fixed string.** Nothing from the notification (title, body,
  tags) is interpolated into it, so a spoofed publish on a leaked topic can at
  worst re-trigger a legitimate pull of `main` — it cannot inject shell.
- Treat the topic like a password: anyone who learns it can trigger deploys.
  It is `chmod 600` on the Pi and a GitHub Actions secret in CI, never in git.
- ntfy.sh is a public relay. The deploy signal carries only a short commit sha,
  no secrets.

Manual pull (what to run when debugging the unattended path):

```bash
~/.ansible-pull/groovepede/backend/ansible/pull-deploy.sh   # or the curl one-liner above
journalctl -u ntfy-client -n 50                             # did the trigger fire?
curl -s https://api-groovepede.gregolsky.pl/healthz          # {"ok":true,"commit":"<sha>"}
```

**Rollback:** `sudo systemctl disable --now ntfy-client` and use `./deploy.sh`.
The push path is unchanged and always works — that's why it stays.

## TLS

TLS ends at Cloudflare's edge, which manages the certificate. nginx speaks plain
HTTP on `:8080`, reachable only on the compose `tunnel` network, so there is no
certificate on the Pi and nothing to renew.

## Genre tags (`/v1/tags`)

`GET /v1/tags?url=<album link>`, signed over `tags:<album link>`. Answers
`200 {"tags":[…]}`, or `202 {"pending":true}` while a background worker looks
the album up: ask again later.

- **One worker, at most one MusicBrainz request a second** for the whole Pi, which
  is MusicBrainz's per-IP limit. A failed lookup is retried after 5s, 30s, 2min,
  10min, then hourly, and dropped after a day. Jobs are in SQLite, so restarts
  keep them.
- **Found tags are cached for 60 days**, "no tags" for a week.
- **It takes a link, not names**, but names can still be made up (anyone can title
  a YouTube video), so the limits below are the protection.
- **Limits:** nginx allows 1 request/s per IP (burst 20); at most 50 waiting
  albums per client (429) and 500 in total (503). Clients take turns. A
  client is an IPv4 address or an IPv6 /64, kept only as a hash whose key changes
  on every start (so a restart also resets the per-client count).
- **Watch it:** `docker compose logs resolver | grep 'tag '` shows failed
  lookups, refused jobs, "tag queue nearly full" at 80%, and an hourly summary.

Deploy the resolver before any app version that calls this.

## Security posture

- **No open ports.** The Pi accepts no inbound connections; cloudflared dials out.
  Scanners can't reach it, and the home IP isn't published.
- **Cloudflare edge** — TLS, DDoS protection, and two settings in the dashboard:
  a custom rule that blocks every path on `$DOMAIN` except `/v1/…`, `/healthz`
  and `/robots.txt` (path probing for `.env`, `wp-login.php`, `.git` … never
  reaches the Pi), and "Block AI bots". Keep Bot Fight Mode **off**: its JS
  challenge would break the PWA's API calls.
- **ECDSA token verification** (primary gate) — 5-min replay window, URL-bound.
  The private key ships in the public PWA bundle, so it's a strong deterrent,
  not airtight auth.
- **nginx per-IP rate limiting** (`RATE_LIMIT` / `RATE_LIMIT_BURST`) → 429 on abuse,
  keyed on the real client IP from `CF-Connecting-IP`.
- **Tag queue limits** — see "Genre tags" above.
- **AI-crawler blocking** — self-identifying training crawlers get `444`.
- **Host allowlist** in the resolver (SSRF hygiene) — only known music-service hosts
  are fetched on the paste-er's behalf.
- The resolver has **no published host port**; it's reachable only via nginx.

The trade-off: Cloudflare terminates TLS, so it sees API traffic in plain text.

### robots.txt

`nginx/app.conf.template` answers `GET /robots.txt` directly with
`Disallow: /`, ahead of the `location /` proxy. This host has no page at any
path — `/v1/…` and `/healthz` are the only real routes, and
Google discovered it purely via Certificate Transparency log monitoring, not a
link from anywhere. A bare `GET /` from a compliant crawler is a 404 the
resolver has no way to prevent; answering robots.txt in nginx first stops that
crawler before it produces one.

### AI-crawler blocking

`nginx/app.conf.template` maps ~18 known training crawlers (GPTBot, ClaudeBot,
CCBot, Bytespider, Google-Extended, PerplexityBot, …) to `444`, behind
Cloudflare's own "Block AI bots" at the edge.

Be clear-eyed about what this buys: User-Agent is trivially spoofable, so it
only stops crawlers that *choose* to identify themselves. It does nothing about
the l9scan/leakix-style scanners that make up most background noise — the
Cloudflare path rule stops those. Test it with:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -A 'GPTBot' https://$DOMAIN/healthz  # empty reply
curl -sS https://$DOMAIN/healthz                                               # {"ok":true}
```

### Access logs

nginx writes `./data/nginx-logs/access.log` (a real file, not the image's stdout
symlink) **and** `/dev/stdout`, so `docker compose logs
nginx` shows the same requests without needing to shell into the container. The
6h maintenance loop caps the file at 50MB and keeps one rotated generation, so
scanner noise can't fill the SD card; stdout itself is capped by Docker's own
`json-file` logging driver (10MB × 3 files per service, set in
`docker-compose.yml`) for the same reason.

Query strings are split by who sees the client IP. nginx's line has the IP, so
`/v1/` requests are logged as path + `?-` (their queries carry pasted album URLs
and, on `/v1/log`, the signed token); other paths keep their query, which is
how scanner payloads stay visible. The resolver's line has no IP and records
the selected params as `query` (`log-query.mjs`): the album URL minus share and
tracking ids (`si`, `utm_*`, …), the artist name and album id, and only the
*presence* of a token. One gap: nginx's error log format isn't configurable, so
an upstream error (resolver down) still prints the full request line there.

The resolver logs structured JSON to stdout via pino (`logger.mjs`) — one line
per request (method/path/status/ms/reqId) plus a `warn`-level line for every
non-obvious failure (upstream errors, cache errors, a rejected token, a client
beacon report). `LOG_LEVEL` (default `info`) controls the floor; set it to
`debug` in `.env` for more detail, or `warn` to quiet it down.

## Operations

```bash
docker compose logs -f resolver         # structured JSON: one line per request + failure diagnostics
docker compose logs -f resolver | jq    # same, pretty-printed
tail -f data/nginx-logs/access.log      # access log (kept at most 30 days)
docker compose restart resolver         # after editing .env
docker compose down                     # stop (keeps the cache volume)
```

The SQLite cache lives in the `resolver-cache` Docker volume. Removing it just
forces re-extraction of every album on its next paste.

## Local test (no TLS / no DNS)

```bash
# Run just the resolver, published locally:
docker compose run --rm -p 8787:8787 -e DB_PATH=/tmp/cache.db resolver
curl localhost:8787/healthz             # → {"ok":true}
# Signed-request smoke: sign a token the same way resolver-core.test.mjs does
# (see its makeToken helper) against
# http://localhost:8787/v1/album?url=... with Origin: http://localhost:5173
```
