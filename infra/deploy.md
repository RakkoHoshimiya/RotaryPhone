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
image: postgres:18.1@sha256:1090bc3a8ccfb0b55f78a494d76f8d603434f7e4553543d6e807bc7bd6bbd17f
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

`docker compose` reads a `.env` file next to the compose file (or the exported
environment). Four variables have no defaults and the stack refuses to start
without them:

```sh
export POSTGRES_PASSWORD="$(openssl rand -base64 32)"   # record it in the vault
export ROTARYPHONE_OIDC_ISSUER=https://login.example.internal/
export ROTARYPHONE_OIDC_AUDIENCE=rotaryphone
export ROTARYPHONE_OIDC_HS256_SECRET="$(openssl rand -base64 32)"
export ROTARYPHONE_RUNNER_SECRET="$(openssl rand -base64 32)"      # api + runner share it
export ROTARYPHONE_COORDINATOR_SECRET="$(openssl rand -base64 32)" # api + coordinator share it
export ROTARY_INSTANCES=codex-primary                              # what this runner serves
```

```sh
docker compose -f infra/compose.yml pull
docker compose -f infra/compose.yml up -d
docker compose -f infra/compose.yml ps        # every service: healthy
```

`POSTGRES_PASSWORD` and the OIDC trio have no defaults. The `${VAR:?…}` form
makes `docker compose` refuse to start rather than boot a database with a known
password — an empty default is how "temporary" credentials become permanent. The
same applies to the two service secrets: the API registers a service identity
only for the secrets it is given, so an absent `ROTARYPHONE_RUNNER_SECRET` means
the runner's every poll is a 401 rather than an error at boot.

The three OIDC values are read by `readApiSettings`; missing any one of them
exits the API with code 2 and a message naming the variable. A deployment that
skips identity does not exist here — there is no "auth disabled" switch.

`ROTARY_INSTANCES` is the runner's list of harness instances. Leaving it empty
exits the runner with code 2, deliberately: an idle runner and a misconfigured
runner look identical in the logs.

### Upgrade

The order matters: the database goes first, then the API, then the rest.

```sh
docker compose -f infra/compose.yml pull
docker compose -f infra/compose.yml up -d --no-deps db        # if the image moved
docker compose -f infra/compose.yml up -d --no-deps api
docker compose -f infra/compose.yml up -d
```

**Migrations are not a separate step.** `runApiMain` calls `migrate()` inside
`listen()` — before the socket is bound (`apps/api/src/main.ts`, the `await
migrate(pool, await readMigrations(settings.migrationsDir))` line). A migration
that throws therefore exits the API process with a non-zero code and the
container never becomes healthy, so `up -d --no-deps api` is already the
"migrate, then serve" step. There is no `dist/migrate.js` to run: the `build`
script is `tsc --noEmit`, and the repository ships no emitted JavaScript at all.

Waiting for the API to report healthy is how you know the migration finished:

```sh
docker compose -f infra/compose.yml ps api     # (healthy) means migrations committed
```

Migration `011-command-receipts` and later are forward-only. There is no down
migration, which is why the rollback path below restores the volume rather than
reversing a schema.

### Stopping dispatches before an upgrade

The coordinator must stop handing out new runs before the API is replaced. There
is no `pause-dispatch` command — the coordinator is a plain loop process, and
stopping it *is* the pause:

```sh
docker compose -f infra/compose.yml stop coordinator
```

The API has a second dispatch path of its own, gated by
`ROTARYPHONE_JOB_DISPATCH` (default `false`, i.e. off). If you turned it on, turn
it off for the window:

```sh
ROTARYPHONE_JOB_DISPATCH=false docker compose -f infra/compose.yml up -d --no-deps api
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

Only one service actually speaks HTTP. The checks differ accordingly:

| Service | Check | Why that one |
| --- | --- | --- |
| `proxy` | `curl --fail http://127.0.0.1/healthz` | nginx answers it itself. The image is Debian and ships `curl`, not `wget`. |
| `web` | `node -e "fetch('…/index.html')"` | The static bundle being served is the only thing worth probing. |
| `api` | `node -e "fetch('…/health/live')"` | Liveness, **not** readiness — see below. |
| `coordinator` | `process.kill(1, 0)` | It has no HTTP surface at all. |
| `runner` | `process.kill(1, 0)` | Same: no HTTP surface. |
| `db` | `pg_isready` | The only service with a real listener besides api/web/proxy. |

The `coordinator` and `runner` checks ask the kernel whether PID 1 is still
there. That is the failure mode that actually happens: a process that exits on a
configuration error leaves the container marked *running* only until someone
restarts the stack by hand. Neither process opens a port, so an HTTP probe
would have to be invented — and a listener that exists only to satisfy a probe is
a listener that can be up while the loop behind it is dead.

`/health/ready` is deliberately **not** used as the container check. On an empty
database it answers `503` with `alerts: [{code: "no-enabled-instance"}, {code:
"backup-never-run"}]`, because a system with no enabled harness instance and no
backup cannot do its job — that is the intended report, not a fault. Wiring it to
a restart policy would restart a perfectly healthy API forever.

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
