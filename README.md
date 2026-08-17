# Cairn

A self-hosted git forge for a company: repositories over HTTPS, pull requests,
issues, and CI that runs on **your own runners** — with first-class Azure
integration (Microsoft Entra ID sign-in, Azure Database for PostgreSQL, Azure
Blob Storage) and a ready-to-use deployment for **Azure Kubernetes Service**.

Think "small GitHub for one organisation": one Node process, one Postgres, one
volume for repositories, runners anywhere.

## What you get

| Area | Features |
| --- | --- |
| **Git** | Smart-HTTP clone/push (protocol v2, gzip), personal access tokens, per-repo permissions (read/write/admin), collaborators, organizations (owners/members), public/private repos, archive/rename/delete, branch & tag management, zip/tar.gz downloads |
| **Code browsing** | File tree with last-commit info, syntax-safe file viewer, README/Markdown rendering, commit history, commit diffs, compare view |
| **Pull requests** | Compare → open PR, conversation with comments, commits & files-changed tabs, mergeability check, **merge or squash** (server-side, no working tree needed), automatic close on branch deletion, CI status per PR |
| **Issues** | Issues with markdown, comments, labels, open/closed, timeline events; issues and PRs share one number sequence |
| **CI / Actions** | GitHub-Actions-style YAML (`.cairn/workflows/*.yml` or `.github/workflows/*.yml`), `push` / `pull_request` / `workflow_dispatch` triggers with branch/path filters, jobs with `needs`, `runs-on` labels, per-step shells, secrets (repo + org/user, encrypted at rest), timeouts, cancel & re-run, live log streaming, log archiving to object storage |
| **Runners** | `cairn-runner` agent (Node) that registers with a token, long-polls for jobs, checks out code with a scoped job token, streams logs, heartbeats, and honours cancellation. Scopes: repository, organization/user, or site-wide. Runs on VMs, containers, or as pods in AKS |
| **Auth** | Local accounts (scrypt), **Sign in with Microsoft** (Entra ID / OIDC + PKCE) with auto-provisioning, domain allow-list and admin-group mapping, first user becomes site admin, bootstrap admin from env |
| **Azure** | Azure Database for PostgreSQL (incl. passwordless Entra auth via workload identity), Azure Blob Storage for logs, Entra ID SSO, Key Vault (CSI) for secrets, Bicep for infra, Helm chart for AKS, `az acr build` image builds |
| **Ops** | JSON logs, `/healthz`, `/readyz`, Prometheus `/metrics`, REST API (`/api/v1`), embedded Postgres (PGlite) for zero-dependency local runs |

## Quick start (local)

Requirements: Node ≥ 24 and `git` on `PATH`. No database needed.

```sh
npm ci
npm start                # http://localhost:3000 — data in ./data (embedded Postgres)
```

1. Open http://localhost:3000, click **Sign up** — the first account becomes the
   site administrator (or set `CAIRN_ADMIN_USER` / `CAIRN_ADMIN_PASSWORD`).
2. **+ New** → create a repository. Push to it with your username and a
   personal access token (*Settings → Access tokens*) as the password:
   ```sh
   git remote add origin http://localhost:3000/<you>/<repo>.git
   git push -u origin main
   ```
3. Add a workflow, e.g. `.cairn/workflows/ci.yml`:
   ```yaml
   name: CI
   on: [push, pull_request]
   jobs:
     test:
       runs-on: [self-hosted, linux]
       steps:
         - run: npm ci
         - run: npm test
   ```
4. Register a runner: repository **Settings → Runners → New runner**, then on
   any machine with Node ≥ 24 + git:
   ```sh
   node src/runner/cli.ts register --url http://localhost:3000 --token cairn_reg_… --labels linux
   node src/runner/cli.ts run
   ```
   Push again and watch the run on the **Actions** tab, logs streaming live.

`node scripts/smoke.ts` performs this whole loop automatically (server, push,
runner, PR, merge) against a throwaway in-memory instance.

## Deploying to AKS

Everything lives under [`deploy/`](deploy/README.md):

- `deploy/azure/main.bicep` — AKS (workload identity, app-routing ingress,
  Key Vault CSI, monitoring), ACR, Azure Database for PostgreSQL Flexible
  Server, Storage account, managed identity + federated credential, Key Vault.
- `deploy/helm/cairn` — Helm chart: single-replica StatefulSet with a
  PersistentVolume for repositories, ingress tuned for large pushes, workload
  identity, optional in-cluster runners, optional Key Vault secret sync.
- `deploy/azure/deploy.sh` — one-shot script: Bicep → `az acr build` (no local
  Docker needed) → Helm.
- `deploy/docker-compose.yml` — for a plain VM.

The short version:

```sh
export RG=cairn-rg LOCATION=eastus2 NAME=cairn CAIRN_HOST=cairn.example.com PG_ADMIN_PASSWORD='…'
./deploy/azure/deploy.sh
```

Then point DNS at the printed ingress IP, create the Entra app registration
for SSO (redirect URI `https://cairn.example.com/login/azure/callback`), and
register runners. Full walkthrough: [`deploy/README.md`](deploy/README.md).

## Documentation

- [Workflow syntax](docs/workflows.md) — triggers, jobs, steps, env vars, secrets
- [Self-hosted runners](docs/runners.md) — how runners work, install, security
- [Configuration](docs/configuration.md) — every environment variable
- [REST API](docs/api.md) — endpoints + runner protocol
- [Architecture](docs/architecture.md) — how it fits together
- [Deployment](deploy/README.md) — AKS + Azure services

The same pages are served in-app at `/docs/*`.

## Development

```sh
npm run check       # biome ci + tsc + vitest — keep green
npm run dev         # node --watch src/server.ts
npm test            # vitest (unit + integration; spins servers on random ports, embedded Postgres)
npm run smoke       # end-to-end smoke (server + git push + runner + PR merge)
npm run lint:fix    # biome, writing fixes
```

TypeScript is run directly by Node 24 (type stripping) — no build step, so
imports carry `.ts` extensions and only erasable syntax is used. See
[`AGENTS.md`](AGENTS.md) for the module map and conventions.

## Limitations & roadmap

Deliberately not in this first version — listed so nobody is surprised:

- **Single server replica.** Repos live on one volume and CI events use an
  in-process bus. Vertical scaling only; runners scale horizontally.
- **HTTPS only** for git (no SSH transport yet). Tokens work everywhere and
  fit an ingress; SSH would need a LoadBalancer service.
- **Workflow subset:** no `uses:` actions/marketplace, no `${{ }}`
  expressions, matrices, `services:`, artifacts/caches, scheduled triggers,
  environments/approvals. `container:` runs on the host with a warning.
- No forks, code review threads/approvals, protected branches, webhooks,
  notifications/email, wikis, or code search. PR checks are informational
  (not enforced on merge).
- Runner executes one job at a time; run several for concurrency.

Natural next steps: webhooks + notifications, branch protection with required
checks, artifacts (the storage layer is already there), Postgres
LISTEN/NOTIFY for multi-replica, SSH transport, `uses:` support for a curated
set of local actions.
