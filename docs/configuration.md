# Configuration reference

Cairn is configured entirely through environment variables. `src/config.ts` is the source of
truth; this page mirrors it.

## Core

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port. |
| `HOST` | `0.0.0.0` | Listen address. |
| `CAIRN_BASE_URL` | `http://localhost:$PORT` | Public URL (scheme + host, no trailing slash). Used for clone URLs shown in the UI, runner job payloads, and the Entra ID redirect URI. **Must** be the real external URL behind an ingress. |
| `CAIRN_DATA_DIR` | `./data` | Root for local state: `repos/` (bare git repositories), `pglite/` (embedded DB when no `DATABASE_URL`), `storage/` (local object storage), `tmp/` (merge scratch), `secret.key` (auto-generated key when `CAIRN_SECRET_KEY` is unset). On Kubernetes mount a PersistentVolume here. |
| `CAIRN_REPOS_DIR` | `$CAIRN_DATA_DIR/repos` | Override the repository directory (e.g. a separate, larger volume). |
| `CAIRN_TMP_DIR` | `$CAIRN_DATA_DIR/tmp` | Scratch space for merges without `git merge-tree` support. Should be on the same filesystem as the repos for speed. |
| `CAIRN_SECRET_KEY` | *(auto-generated)* | 64 hex chars (32 bytes) or any long random string. Signs CSRF/OIDC state, encrypts CI secrets at rest, and derives job tokens. **Set explicitly in production and never rotate casually** — rotating it makes existing encrypted CI secrets unreadable. |
| `CAIRN_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error`. Logs are JSON lines on stderr. |
| `CAIRN_REQUEST_LOG` | `true` | Log every HTTP request. |

## Database

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | *(unset → embedded PGlite)* | PostgreSQL connection string, e.g. `postgres://user:pass@host:5432/cairn?sslmode=require`. Azure Database for PostgreSQL requires `sslmode=require`. |
| `DATABASE_AZURE_AD_AUTH` | `false` | When `true`, the password in `DATABASE_URL` is ignored and an access token for `https://ossrdbms-aad.database.windows.net` is acquired with `DefaultAzureCredential` (workload identity on AKS). The user in the URL must be the Entra principal name configured on the server. |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | `true` | Set `false` only for self-signed database certificates. |

Without `DATABASE_URL`, Cairn runs an embedded PostgreSQL (PGlite) under `$CAIRN_DATA_DIR/pglite`. That is fine for evaluation and single-node use, but production deployments should use a managed PostgreSQL. Migrations run automatically at startup.

## Object storage (job logs, future artifacts)

| Variable | Default | Purpose |
| --- | --- | --- |
| `CAIRN_STORAGE` | `local`, or `azure` if an Azure variable below is set | Backend selection. |
| `AZURE_STORAGE_ACCOUNT` | | Storage account name; authenticated with `DefaultAzureCredential` (workload identity / managed identity / `az login`). Needs the **Storage Blob Data Contributor** role. |
| `AZURE_STORAGE_CONNECTION_STRING` | | Alternative to workload identity. |
| `AZURE_STORAGE_CONTAINER` | `cairn` | Blob container (created if missing and permitted). |

## Authentication & access

| Variable | Default | Purpose |
| --- | --- | --- |
| `CAIRN_ADMIN_USER` / `CAIRN_ADMIN_PASSWORD` / `CAIRN_ADMIN_EMAIL` | | Bootstrap a site administrator at startup (created if missing, promoted if present). Note: `admin` is a reserved username. |
| `CAIRN_ALLOW_REGISTRATION` | `true` | Allow self-service sign-up. The very first user is always allowed and becomes an administrator. |
| `CAIRN_ALLOW_ANONYMOUS_READ` | `false` | Let unauthenticated visitors read **public** repositories (web + git clone). |
| `CAIRN_ALLOW_ORG_CREATION` | `true` | Whether any user may create organizations (else admins only). |
| `CAIRN_ENTRA_TENANT_ID` / `CAIRN_ENTRA_CLIENT_ID` / `CAIRN_ENTRA_CLIENT_SECRET` | | Enable **Sign in with Microsoft** (Entra ID, OIDC authorization code + PKCE). Redirect URI to register: `$CAIRN_BASE_URL/login/azure/callback`. Deliberately *not* named `AZURE_*` so they never collide with the variables the Azure SDK / workload identity webhook use for the managed identity. |
| `CAIRN_ENTRA_AUTO_CREATE` | `true` | Auto-provision accounts on first Microsoft sign-in (else the account must exist with a matching email). |
| `CAIRN_ENTRA_ALLOWED_DOMAINS` | *(any)* | Comma-separated email domains allowed to sign in via Entra ID. |
| `CAIRN_ENTRA_ADMIN_GROUP_ID` | | Entra group object id whose members become site admins (requires the `groups` claim in the app registration's token configuration). |

## CI tuning

| Variable | Default | Purpose |
| --- | --- | --- |
| `CAIRN_LONG_POLL_SECONDS` | `25` | How long a runner's job request is held open before returning 204. Keep below any proxy idle timeout. |
| `CAIRN_JOB_HEARTBEAT_TIMEOUT_SECONDS` | `120` | In-progress jobs without a heartbeat for this long are failed ("runner lost"). |
| `CAIRN_RUNNER_OFFLINE_SECONDS` | `90` | Runners silent for this long show as offline. |
| `CAIRN_DEFAULT_JOB_TIMEOUT_MINUTES` | `60` | Job timeout when the workflow does not set `timeout-minutes`. |
| `CAIRN_MAX_RENDER_BYTES` | `1048576` | Largest blob rendered inline in the file viewer. |

## Health & metrics

- `GET /healthz` — liveness (always 200 once listening)
- `GET /readyz` — readiness (200 when the database answers)
- `GET /metrics` — Prometheus text format (job/run/runner counts by status)

## Runner (`cairn-runner`)

| Variable | Purpose |
| --- | --- |
| `CAIRN_URL` | Server base URL. |
| `CAIRN_REGISTRATION_TOKEN` | Registration token from *Settings → Runners* (repo, org/user, or site level). |
| `CAIRN_RUNNER_NAME` | Runner display name (default: hostname). |
| `CAIRN_RUNNER_LABELS` | Extra comma-separated labels (`self-hosted`, OS and arch are always added). |
| `CAIRN_RUNNER_DIR` | Config + work directory (default `./.cairn-runner`). |
