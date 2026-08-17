# Architecture

```
                 ┌──────────────────────────────────────────────────────────┐
  browsers ────► │  Cairn server (Node 24, single process)                  │
  git clients ─► │                                                          │
  runners ─────► │  Hono HTTP: web UI (SSR) · REST API · git smart HTTP     │
                 │  services/: users, repos, issues, pulls, runners, secrets │
                 │  ci/: workflow parser · triggers · scheduler · logs      │
                 │  git/: bare repos on disk via the `git` binary           │
                 └──────┬───────────────┬────────────────┬─────────────────┘
                        │               │                │
                 PostgreSQL        filesystem       object storage
             (Azure Database   (PersistentVolume:   (Azure Blob / local:
              for PostgreSQL     bare repos, tmp)     job logs, artifacts)
              or embedded PGlite)
```

## Server

One Node process serves everything. Requests flow through Hono routers in
`src/app.ts`:

- `src/api/git.ts` — git smart HTTP (`info/refs`, `git-upload-pack`,
  `git-receive-pack`). Bodies are streamed to/from a spawned `git upload-pack`
  / `git receive-pack --stateless-rpc`; gzip request bodies are decompressed
  on the fly. Auth is HTTP Basic (password or PAT) or a job token. After a
  successful push the ref map is diffed and `refs:updated` is emitted **before
  the response ends**, so `git push` returns only once PRs are synced and CI
  runs are queued.
- `src/api/runner.ts` — the runner protocol (register / long-poll / logs /
  heartbeat / complete).
- `src/api/v1.ts` — REST API.
- `src/web/*` — server-rendered pages using Hono's `html` tagged template
  (no client build). `app.js` adds live log streaming (SSE), relative times,
  copy buttons and confirms.

Cross-cutting: `src/auth/middleware.ts` (sessions, CSRF double-submit,
token auth, repo permission loading), `src/context.ts` (the `AppContext` with
db, storage, logger, and an in-process event bus).

## Data

- **PostgreSQL** holds everything except git objects: users/orgs (one
  `users` table with `kind`), repos, collaborators, issues/PRs (PRs are issues
  with a `pull_requests` row), comments/events/labels, secrets (AES-256-GCM
  ciphertext), runners, registration tokens, workflow runs, jobs, and live
  job log chunks. Schema lives in `src/db/migrations/*.sql`, applied at boot.
  Without `DATABASE_URL` an embedded PGlite (WASM Postgres) is used — handy for
  development and tests, and it means every test runs against real Postgres
  semantics.
- **Bare git repositories** live under `$CAIRN_DATA_DIR/repos/<owner>/<repo>.git`.
  All git operations shell out to the `git` binary (`src/git/repo.ts`);
  merges use `git merge-tree --write-tree` + `commit-tree` + compare-and-swap
  `update-ref` when git ≥ 2.38, otherwise a temporary clone.
- **Object storage** (`src/storage/`) receives finished job logs (moved out of
  the DB when a job completes). Local filesystem or Azure Blob Storage.

## CI flow

1. Push / PR event → `src/ci/trigger.ts` reads workflow files at the commit,
   parses them (`workflow.ts`), evaluates filters, and creates a run with one
   job row per workflow job (`runs.ts#createRun`). Jobs with `needs` start as
   `waiting`, others `queued`; `if: false` jobs are pre-skipped.
2. Runners long-poll `/api/v1/runners/jobs/request`. `scheduler.ts#claimJob`
   atomically assigns the oldest matching queued job (`FOR UPDATE SKIP
   LOCKED`; label subset via `runs_on <@ labels`; scope check) and mints a
   per-job token. The in-process `jobs:queued` event wakes waiting pollers
   instantly; a 5 s poll is the fallback.
3. The runner streams log chunks; the server stores them and fans them out
   over `job:log` events to SSE viewers.
4. `complete` → `finishJob` → `advanceRun` releases dependents / skips them /
   finalizes the run, then archives the log to storage.
5. A 15 s reaper fails jobs without heartbeats, cancels overdue jobs, marks
   silent runners offline, and purges expired tokens/sessions.

## Why single replica

Git repositories are on one volume and CI wake-ups/log fan-out use an
in-process event bus, so the server runs as **one** replica (a Kubernetes
StatefulSet). Everything that would be needed for horizontal scaling —
Postgres LISTEN/NOTIFY for events, shared storage or a git proxy layer — is
listed in the roadmap; for a company-scale forge one well-sized pod is
typically plenty (git operations are cheap; the heavy lifting happens on
runners).

## Security model

- Session cookies (`HttpOnly`, `SameSite=Lax`, `Secure` behind HTTPS) +
  double-submit CSRF token on every form.
- The JSON API accepts session cookies for `GET` only; writes need a PAT.
- Passwords are scrypt-hashed; tokens are stored as SHA-256 hashes; CI
  secrets are AES-256-GCM encrypted with a key derived from `CAIRN_SECRET_KEY`.
- Repository visibility: private (owner, collaborators, org members, site
  admins) or public (any signed-in user; anonymous only if
  `CAIRN_ALLOW_ANONYMOUS_READ`). Permissions: read / write / admin.
- Markdown is rendered with raw HTML escaped and unsafe URL schemes dropped;
  raw file downloads are served with a restrictive CSP and `nosniff`.
- Job tokens are repository-scoped, read-only, and revoked on completion.
