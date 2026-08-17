# Cairn — agent guide

Self-hosted git forge (repos over smart HTTP, PRs, issues, CI on self-hosted
runners) built for AKS with Azure integrations. Read `README.md` for the
product overview and `docs/architecture.md` for how the pieces fit; this file
is about working in the tree.

## Commands

```sh
npm run check        # biome ci + tsc --noEmit + vitest — must stay green
npm run lint:fix     # biome, writing fixes
npm test             # vitest run (unit tests colocated in src/, integration in tests/)
npm run smoke        # scripts/smoke.ts: boots a server, pushes, runs a runner, merges a PR
npm start            # node src/server.ts (embedded PGlite unless DATABASE_URL is set)
npm run dev          # node --watch src/server.ts
node src/runner/cli.ts <register|run|start|status>   # the CI runner CLI
```

Node ≥ 24 required (`.nvmrc`). On this machine use nvm's v24
(`export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"`); the tree
installs Linux-native (pure JS + prebuilt binaries: PGlite WASM, esbuild,
biome). `git` must be on `PATH` — everything git-related shells out to it.

No build step: Node runs the `.ts` files directly (type stripping). That means
imports need explicit `.ts` extensions, and **only erasable TS syntax** — no
`enum`, no parameter properties, no namespaces (`erasableSyntaxOnly` in
tsconfig enforces it).

## Layout

```
src/server.ts        entry: config → context → migrations → hono → listen (+ reaper)
src/app.ts           router assembly, error handling, health/metrics/static
src/config.ts        env → Config (documented in docs/configuration.md; keep both in sync)
src/context.ts       AppContext {config, db, storage, log, events} + typed event bus
src/http.ts          Hono Env/Variables types (ctx, user, csrf, repo, perm, org, runner)
src/db/              openDb (pg | PGlite behind one Queryable interface), migrate, migrations/*.sql
src/lib/             crypto (scrypt, tokens, AES-GCM, HMAC), errors (HttpError), log, glob, ansi, time
src/git/             exec (spawn git), repo (GitRepo: bare repo ops, merge), diff parser, smart-http
src/auth/            middleware (session, CSRF, token auth, withRepo permission loader), oidc (Entra ID)
src/services/        SQL-backed domain modules: users, sessions, tokens, orgs, repos (+permissions),
                     issues (+labels/comments/timeline), pulls (create/sync/merge), runners, secrets, types
src/ci/              workflow (YAML → model), trigger (events → runs), runs (queries, advanceRun),
                     scheduler (claimJob/waitForJob/heartbeat/reaper), logs (chunks + archive)
src/storage/         Storage interface: local fs, Azure Blob
src/api/             git.ts (smart HTTP routes), runner.ts (runner protocol), v1.ts (REST API)
src/web/             server-rendered UI: layout, components, markdown, pages (repo, issues, pulls,
                     actions, settings, user-settings, org, admin, dashboard, profile, auth), static/
src/runner/          cairn-runner: cli, config, client, executor (checkout + steps), loop
tests/               integration tests (helpers.ts boots a real server on a random port)
scripts/smoke.ts     end-to-end smoke
deploy/              Dockerfile targets are at the root; deploy/ has Helm chart, Bicep, deploy.sh, compose
docs/                workflows, runners, api, configuration, architecture (also served at /docs/*)
```

## Invariants and gotchas

- **Permissions go through `withRepo(min)` / `repoPermission`.** Every repo
  route is mounted under `repoRoutes.use('*', withRepo('read'))`; write/admin
  actions call `assertPerm` or use `withRepo('admin')` (settings). Private
  repos must look like 404 to strangers.
- **Web routes use session cookies + CSRF form field; API and git routes use
  tokens.** `apiGuard` rejects session-cookie writes on `/api/*`. Don't accept
  Basic/Bearer on web pages or cookies on git endpoints.
- **Post-receive work runs before the push response ends** (`serveRpc`
  `beforeEnd`), so `git push` returning means PR sync + CI queueing are done.
  Tests rely on this.
- **Events:** `refs:updated` and `pull:updated` are emitted with `emitAsync`
  (awaited); `jobs:queued` / `job:log` / `job:update` / `run:update` are
  fire-and-forget. CI wiring lives in `installCiTriggers` (called by
  `createApp`).
- **Job claiming is one SQL statement** (`claimJob`: CTE with
  `FOR UPDATE SKIP LOCKED`, `runs_on <@ labels`, scope predicate). Keep it
  atomic; the long-poll (`waitForJob`) wakes on `jobs:queued` and polls every
  5 s as a fallback.
- **`advanceRun` is the only place run/job dependency state changes** — call
  it after any job status change.
- **SQL parameter typing:** cast ambiguous params (`$2::text`, `$3::int`);
  Postgres will otherwise infer text and fail on integer columns. Use
  `count(*)::int` — `pg` returns bigint as string.
- **Migrations are append-only** (`src/db/migrations/NNNN_*.sql`, applied in
  order at boot, tracked in `schema_migrations`). Never edit an applied file.
- **Never trust the DB with rendered HTML:** everything goes through Hono's
  `html` template (auto-escaped) or `renderMarkdown` (raw HTML escaped, unsafe
  URLs dropped). Use `raw()` only for output of those two.
- **Secrets never leave the server unencrypted** except in a job payload to
  the runner assigned to that job. `resolveSecretsForRepo` is the only
  decrypt path.
- **Reserved usernames** live in `RESERVED_NAMES` (`admin`, `api`, `login`,
  …) because `/:owner` is the catch-all route.
- git ≥ 2.38 lets merges use `merge-tree --write-tree`; older git (like the
  2.34 in this WSL) falls back to a temp clone. Both paths are exercised by
  the PR tests depending on the host git.
- Tests share the process with the server they start — never use sync child
  processes in tests (deadlock); `tests/helpers.ts` wraps git asynchronously.

## Deployment assets

`deploy/` (Helm chart, Bicep, `deploy.sh`, compose) and the root `Dockerfile`
can't be executed here (no docker/az/kubectl), but they *can* be validated:
`helm lint deploy/helm/cairn --set baseUrl=https://x`, `helm template … |
kubeconform -strict -skip SecretProviderClass,ServiceMonitor`, and
`(cd deploy/azure && bicep build main.bicep)` — `helm`, `bicep`, and
`kubeconform` are static binaries in `~/.local/bin` on this machine. Keep the
env-var contract in `src/config.ts`, `docs/configuration.md`, and the chart's
`configmap.yaml`/`values.yaml` in sync; numeric values must go through
`int64` in templates (Helm renders `1048576` as `1.048576e+06` otherwise).

## Adding things

- New page → `src/web/<area>.ts`, mount in `src/web/repo.ts` (repo-scoped) or
  `src/app.ts`; use `repoPage(c, tab, title, content)` / `page(c, …)`.
- New API endpoint → `src/api/v1.ts` (`repos` sub-router for repo-scoped).
- New config → `src/config.ts` **and** `docs/configuration.md` **and**
  `deploy/helm/cairn/values.yaml` if it should be settable there.
- New workflow feature → `src/ci/workflow.ts` (+ test), executor in
  `src/runner/executor.ts`, docs in `docs/workflows.md`.
