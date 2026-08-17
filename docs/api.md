# REST API (v1)

Base path: `/api/v1`. JSON in, JSON out. Authenticate with a personal access
token (create one under *Settings → Access tokens*):

```
Authorization: Bearer cairn_pat_…            # preferred
Authorization: Basic base64(username:cairn_pat_…)
```

Browser sessions may call `GET` endpoints; anything else needs a token.
Errors are `{ "error": "<code>", "message": "…" }` with the matching HTTP
status (`401` bad/missing credentials, `403`, `404`, `409`, `422`).

The shapes deliberately resemble GitHub's REST API so scripts port easily,
but this is a small subset.

## Current user & repositories

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/user` | current user |
| GET | `/user/repos` | repositories you can write to |
| POST | `/user/repos` | `{name, description?, private?=true, default_branch?, auto_init?}` |
| POST | `/orgs/:org/repos` | same body, org must include you |
| GET | `/repos/:owner/:repo` | includes `permissions` |
| PATCH | `/repos/:owner/:repo` | `{description?, private?, default_branch?, archived?}` (admin) |
| DELETE | `/repos/:owner/:repo` | admin |
| GET | `/repos/:owner/:repo/branches` | |
| GET | `/repos/:owner/:repo/tags` | |
| GET | `/repos/:owner/:repo/commits?sha=&path=&page=&per_page=` | |
| GET | `/repos/:owner/:repo/commits/:sha` | with changed files |
| GET | `/repos/:owner/:repo/contents/:path?ref=` | directory listing or `{content: base64}` |

## Issues & pull requests

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/repos/:owner/:repo/issues?state=open|closed|all&labels=&page=` | |
| POST | `/repos/:owner/:repo/issues` | `{title, body?}` |
| GET / PATCH | `/repos/:owner/:repo/issues/:number` | PATCH `{title?, body?, state?}` — works for PRs too |
| GET / POST | `/repos/:owner/:repo/issues/:number/comments` | POST `{body}` |
| GET | `/repos/:owner/:repo/pulls?state=` | |
| POST | `/repos/:owner/:repo/pulls` | `{title, body?, head, base?}` (write) |
| GET | `/repos/:owner/:repo/pulls/:number` | includes `commits`, `ahead`, `behind` |
| POST | `/repos/:owner/:repo/pulls/:number/merge` | `{merge_method?: merge|squash, commit_message?}` → `{merged, sha}`; `405` when not mergeable |

## Actions (CI)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/repos/:owner/:repo/actions/runs?branch=&event=&status=&workflow=&page=` | `{total_count, workflow_runs}` |
| GET | `/repos/:owner/:repo/actions/runs/:run_number` | |
| GET | `/repos/:owner/:repo/actions/runs/:run_number/jobs` | `{total_count, jobs}` |
| POST | `/repos/:owner/:repo/actions/runs/:run_number/cancel` | write |
| POST | `/repos/:owner/:repo/actions/runs/:run_number/rerun` | write; returns the new run |
| GET | `/repos/:owner/:repo/actions/jobs/:id` | |
| GET | `/repos/:owner/:repo/actions/jobs/:id/logs` | plain text |
| POST | `/repos/:owner/:repo/actions/workflows/:file/dispatches` | `{ref?, inputs?}`; `:file` may be `ci.yml` or the full path |
| GET | `/repos/:owner/:repo/actions/runners` | runners that can serve this repo |
| POST | `/repos/:owner/:repo/actions/runners/registration-token` | admin → `{token, expires_at}` |
| POST | `/orgs/:org/actions/runners/registration-token` | org owner |
| GET | `/orgs/:org/actions/runners` | |
| POST | `/user/actions/runners/registration-token` | your user-level runners |
| POST | `/admin/runners/registration-token` | site admin; site-wide runners |
| POST | `/admin/users` | site admin: `{login, email?, password?, site_admin?}` |

Run numbers (`run_number`) are per repository, like the UI; job ids are global.

## Runner protocol

Used by `cairn-runner`; documented for people writing their own agent.
Bearer auth with the **runner token** except for registration.

| Method | Path | Body → Response |
| --- | --- | --- |
| POST | `/runners/register` | `{registration_token, name, labels[], version, os, arch, hostname}` → `{runner_id, token, labels, server_url}` |
| GET | `/runners/me` | |
| POST | `/runners/labels` | `{labels[]}` |
| POST | `/runners/jobs/request` | long-poll; `204` when idle, else `{job}` with repo, `sha`, `ref`, `definition.steps`, `env`, `secrets`, `token`, `timeout_minutes` |
| POST | `/runners/jobs/:id/logs` | text body (or `{content}`) — appended, streamed live to viewers |
| POST | `/runners/jobs/:id/heartbeat` | `{}` → `{cancel: boolean}`; send at least every ~30 s |
| POST | `/runners/jobs/:id/complete` | `{conclusion: success|failure|cancelled|timed_out, steps: [{index, name, status, exitCode, startedAt, completedAt}]}` |

## Git over HTTPS

`https://<host>/<owner>/<repo>.git` (the `.git` suffix is optional) — smart
HTTP only, protocol v2 supported. Authenticate with HTTP Basic using your
username and either your password or a personal access token; any username
(e.g. `x-access-token`) works with a token. CI jobs use their job token the
same way.
