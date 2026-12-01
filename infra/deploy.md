# RP-O03 — deploying to one host.

This document is the deployment's contract with whoever runs it. The compose file
and the proxy config are checked mechanically by `pnpm test:ticket RP-O03`; what
cannot be checked mechanically is written down here, because a runbook nobody
reading it can follow is the same as having no runbook.

## Topology

```
            ┌──────────────────────────── the internet ────────────────────────────┐
            │                                                                      │
   :80 ─────┤  proxy (nginx)  ── redirect 308 ─────────────────────────────────┐   │
   :443 ────┤      │                                                        │   │
            │      ├── /api/ .......................... api:8080              │   │
            │      ├── /api/v1/projects/*/events ....... api:8080  (unbuffered)│   │
            │      └── /* ............................. web:8080              │   │
            └──────┼───────────────────────────────────────────────────────────┼───┘
                   │  network: edge (the only published one)                    │
      ┌────────────┼────────────────────────────────────────────────────────────┘
      │            │
      │   ┌────────┴─────┐        ┌──────────────┐        ┌───────────────┐
      └───┤  api         ├────────┤  coordinator ├────────┤  runner       │
          │  edge + back │        │  back only   │        │  back only    │
          └──────┬───────┘        └──────┬───────┘        └───────┬───────┘
                 │                       │                        │
                 └──────────────┬────────┘                docker.sock
                                │                                │
                        ┌───────┴────────┐              job containers
                        │  db (18.1)     │              (no socket, no net)
                        │  back only     │
                        └────────────────┘
```

`back` is declared `internal: true`, so no container on it has a default gateway.
That is the difference between "the database is behind a firewall" and "the
database cannot be reached from the internet even if the firewall is wrong".

## What is pinned, and why

Every image is pinned by digest, not by tag:

```yaml
image: postgres:18.1@sha256:5e6f7081…
```

A tag is a mutable pointer maintained by a third party. Deploying `postgres:18`
means the machine that restarts on Thursday may be running a different build than
the one that passed acceptance on Tuesday, and nothing in the repository records
which one it was. A digest is immutable: `docker pull` either gets those exact
bytes or fails.

**Even the tag is kept** — `postgres:18.1@sha256:…` reads better in logs and tells a
human which release was intended, while the digest decides what actually runs. The
two must agree; `docker pull` rejects a tag/digest pair that disagree, which turns a
typo into a startup failure instead of a silent downgrade.

### Refreshing a digest

1. Resolve on a machine with registry access, never on the production host:
   ```sh
   docker buildx imagetools inspect postgres:18.1 --format '{{.Manifest.Digest}}'
   ```
2. Replace the digest in `infra/compose.yml`.
3. Run `pnpm test:ticket RP-O03` — the shape checks catch a truncated or malformed
   digest before anyone tries to deploy it.
4. Record the change with the reason in the commit message ("security update",
   "new feature" are not reasons).

## Starting, upgrading, rolling back

### First start

```sh
export ROTARYPHONE_HOST=rotaryphone.internal
export POSTGRES_PASSWORD="$(openssl rand -base64 32)"   # record it in the vault
docker compose -f infra/compose.yml pull
docker compose -f infra/compose.yml up -d
docker compose -f infra/compose.yml ps        # every service: healthy
```

`POSTGRES_PASSWORD` and `ROTARYPHONE_HOST` have no defaults. The `${VAR:?…}` form
makes `docker compose` refuse to start rather than boot a database with a known
password — an empty default is how "temporary" credentials become permanent.

### Upgrade

The order matters: the database goes first, then the API, then the rest.

```sh
docker compose -f infra/compose.yml pull
docker compose -f infra/compose.yml run --rm api node dist/migrate.js
docker compose -f infra/compose.yml up -d --no-deps db        # if the image moved
docker compose -f infra/compose.yml up -d --no-deps api
docker compose -f infra/compose.yml up -d
```

Migrations run as a one-shot process before the API starts, not from the API's
startup hook. A migration that fails should stop the deploy with a non-zero exit
code, not leave a half-migrated API serving requests.

Migration `011-command-receipts` and later are forward-only. There is no down
migration, which is why the rollback path below restores the volume rather than
reversing a schema.

### Stopping dispatches before an upgrade

The coordinator must stop handing out new runs before the API is replaced:

```sh
docker compose -f infra/compose.yml exec coordinator \
  node dist/pause-dispatch.js --reason "upgrade to <digest>"
```

In-flight runs are allowed to finish; the runner rejects new leases. Skipping this
step produces runs that span two API versions, whose events are written by code
that no longer exists in the running image.

### Rollback

Two paths, depending on what broke.

**The application, not the schema:**

```sh
git revert <deploy-commit>           # restores the previous digests
docker compose -f infra/compose.yml pull
docker compose -f infra/compose.yml up -d --no-deps api web coordinator runner
```

**The schema:** restore `pgdata` from the snapshot taken before the migration.

```sh
docker compose -f infra/compose.yml stop api coordinator runner
docker run --rm -v rotaryphone_pgdata:/target -v "$PWD/backups":/backup \
  postgres:18.1@sha256:… sh -c 'rm -rf /target/* && tar xzf /backup/pgdata-<ts>.tar.gz -C /target'
docker compose -f infra/compose.yml up -d
```

The snapshot is taken immediately before step 4 above, every time, including
"trivial" migrations. A restore that has never been rehearsed is a hope.

## Health and the identity header

Every service declares a `healthcheck`; `depends_on: condition: service_healthy`
means the stack comes up in dependency order instead of racing. The proxy itself
answers `/healthz` without touching a backend, so a load balancer can distinguish
"nginx is alive" from "the API is alive".

Identity is established at the proxy and nowhere else:

```nginx
proxy_set_header X-Rotaryphone-User "";
proxy_set_header X-Rotaryphone-Roles "";
```

These are **overwrites, not appends**. An inbound request carrying
`X-Rotaryphone-User: alice` has that header replaced with an empty value, so the API
never sees it. The API derives identity from the session cookie (RP-F04), and the
proxy's only job is to make sure the client cannot forge a competing claim.

`X-Request-Id` is generated by nginx (`$request_id`) and forwarded to the API and,
from there, into structured logs. It is generated, not accepted, for the same
reason.

## Event streams

```nginx
location ~ ^/api/v1/projects/[^/]+/events$ {
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    chunked_transfer_encoding on;
    proxy_read_timeout 3600s;
}
```

Without `proxy_buffering off`, nginx holds frames until its buffer fills: the page
shows nothing for a while, then everything at once. Reconnection is worse —
`Last-Event-ID` resumes from a sequence the server already believes it delivered, so
the buffer silently eats the gap. This is the single most common way an SSE feature
"works in development, hangs in production", because there is no proxy in front of
the dev server.

`gzip off` on this location: compressing a stream adds a second buffer and, for
small frames, CPU cost with no benefit.

`proxy_read_timeout 3600s`: the default 60s cuts an idle stream. The API sends a
heartbeat every 15s (RP-F10), which keeps it alive, but the timeout is raised
anyway — a heartbeat that arrives one second late should not look like a disconnect.

## What this ticket does not do

- **It does not start the real process.** The compose file is validated by
  `tests/tickets/RP-O03.test.ts` as a *document*: images pinned, networks split,
  headers set, buffering off. Bringing the stack up for real is RP-I04/RP-I07 and
  needs the operator's authorisation, per the plan's "试点部署需负责人授权".
- **It does not manage secrets.** `credentials` is a named volume mounted read-only
  into the runner; filling it is an operator action, and RP-O06/RP-O07 verify the
  accounts inside it actually work.
- **It does not configure TLS renewal.** The certificate directory is mounted, so a
  renewal is a file replacement plus `docker compose exec proxy nginx -s reload`.
  Wiring ACME is deliberately left out of the repository.
- **It does not pin the base OS.** `nginx:1.29.3` and `postgres:18.1` are upstream
  images; the application images are built by CI and their digests change every
  release. The reproducibility guarantee is "the digests in this file are the ones
  that run", not "the digests never change".
