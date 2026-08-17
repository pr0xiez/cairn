# Workflow syntax

Cairn runs CI workflows defined as YAML files in your repository under
`.cairn/workflows/` (preferred) or `.github/workflows/` (so existing GitHub
workflows can be brought over). The syntax is a **subset of GitHub Actions**:
if you know Actions you already know most of this. Anything not listed here is
unsupported and will make the workflow show as *invalid* on the Actions tab.

```yaml
name: CI                      # display name (defaults to the file name)

on:                           # triggers — string, list, or mapping
  push:
    branches: [main, 'release/**']   # glob filters: *, **, ?, ! negation
    branches-ignore: [wip/**]
    tags: ['v*']              # tag pushes; if only `tags:` is set, branch pushes are ignored
    paths: ['src/**']         # only run when matching files changed
    paths-ignore: ['docs/**']
  pull_request:
    branches: [main]          # filters the *base* branch
    types: [opened, synchronize, reopened]   # default
  workflow_dispatch:          # "Run workflow" button + POST /dispatches
    inputs:
      environment:
        type: choice          # string | boolean | choice
        options: [dev, prod]
        default: dev
        required: false
        description: Where to deploy

env:                          # workflow-level env, merged into every job
  NODE_ENV: test

jobs:
  test:                       # job id: [A-Za-z_][A-Za-z0-9_-]*
    name: Unit tests          # optional display name
    runs-on: [self-hosted, linux]   # labels — ALL must be present on the runner
    timeout-minutes: 30       # default from CAIRN_DEFAULT_JOB_TIMEOUT_MINUTES (60)
    env: { CI: "1" }
    checkout:                 # optional; default is a shallow (depth 1) checkout of the commit
      fetch-depth: 0          # 0 = full history
    steps:
      - uses: actions/checkout@v4   # accepted as a no-op (checkout already happened)
      - name: Install
        run: npm ci
      - name: Test
        run: npm test
        shell: bash           # bash (default on Linux/macOS) | sh | pwsh | powershell | cmd | python | node | "<cmd> {0}"
        working-directory: packages/app
        env: { EXTRA: value }
        continue-on-error: false
        timeout-minutes: 10
  deploy:
    needs: [test]             # runs after `test` succeeds; skipped if it fails
    if: false                 # only the constants true/false/always() are understood
    steps:
      - run: ./deploy.sh
```

## Triggers

| Event | When | Ref / sha the job sees |
| --- | --- | --- |
| `push` | a branch or tag is pushed (also after a PR merge, and when a branch is created in the UI) | the pushed ref and new commit |
| `pull_request` | a PR is opened, reopened, or its head branch receives new commits (`synchronize`) | `refs/pull/<n>/head` and the PR head sha; `CAIRN_BASE_REF` is the base branch |
| `workflow_dispatch` | someone with write access clicks *Run workflow* or calls the API | the chosen branch's tip |

Filters use GitHub's glob rules: `*` matches within a path segment, `**`
across segments, `?` a single character, and a leading `!` negates. Patterns
are applied in order; the last match wins.

## Jobs and runners

`runs-on` is a list of **labels**. A job is handed to the first online runner
whose label set is a superset of the job's labels and whose scope covers the
repository (site-wide runners serve everything; organization/user runners
serve that owner's repositories; repository runners serve only that
repository). Every runner has `self-hosted`, its OS (`linux`, `macos`,
`windows`) and architecture (`x64`, `arm64`) plus whatever you added at
registration.

For convenience the hosted GitHub labels `ubuntu-*`, `windows-*`, `macos-*`
map to `[self-hosted, linux|windows|macos]`.

`needs` builds a dependency graph. Dependent jobs are queued only when every
dependency succeeded; if one fails or is cancelled the dependents are
**skipped** and the run is marked failed.

## Steps

Every step is a shell script (`run:`); there is no marketplace of reusable
actions. `uses: actions/checkout@*` is tolerated as a no-op because the runner
checks the repository out before the first step. Any other `uses:` makes the
workflow invalid — replace it with the equivalent commands.

Scripts run from the workspace (`CAIRN_WORKSPACE`, also `GITHUB_WORKSPACE`)
with `bash --noprofile --norc -eo pipefail` by default, so the first failing
command fails the step. Steps run in order; after a failed step the remaining
steps are skipped unless the failed one had `continue-on-error: true`.

## Environment variables

Available in every step (GitHub-compatible aliases in the second column):

| Cairn | GitHub alias | Meaning |
| --- | --- | --- |
| `CAIRN_SERVER_URL` | `GITHUB_SERVER_URL` | base URL of the server |
| `CAIRN_REPOSITORY` | `GITHUB_REPOSITORY` | `owner/name` |
| `CAIRN_REPOSITORY_OWNER` | `GITHUB_REPOSITORY_OWNER` | owner |
| `CAIRN_SHA` | `GITHUB_SHA` | commit being built |
| `CAIRN_REF` / `CAIRN_REF_NAME` | `GITHUB_REF` / `GITHUB_REF_NAME` | full ref / short name |
| `CAIRN_HEAD_REF` / `CAIRN_BASE_REF` | `GITHUB_HEAD_REF` / `GITHUB_BASE_REF` | PR head / base branch |
| `CAIRN_EVENT_NAME` | `GITHUB_EVENT_NAME` | `push`, `pull_request`, `workflow_dispatch` |
| `CAIRN_RUN_ID` / `CAIRN_RUN_NUMBER` | `GITHUB_RUN_ID` / `GITHUB_RUN_NUMBER` | run identifiers |
| `CAIRN_JOB` / `CAIRN_JOB_ID` | `GITHUB_JOB` | job id / database id |
| `CAIRN_ACTOR` | `GITHUB_ACTOR` | who triggered the run |
| `CAIRN_WORKFLOW` | `GITHUB_WORKFLOW` | workflow name |
| `CAIRN_WORKSPACE` | `GITHUB_WORKSPACE` | checkout directory |
| `CAIRN_TOKEN` | `GITHUB_TOKEN` | short-lived token with **read** access to this repository (valid while the job runs) |
| `CAIRN_RUNNER_NAME` / `CAIRN_RUNNER_OS` | `RUNNER_NAME` / `RUNNER_OS` | runner info |
| `INPUT_<NAME>` | | `workflow_dispatch` inputs, upper-cased |
| `CI=true`, `CAIRN=true` | | |

Git commands inside a step authenticate to the Cairn server automatically
(the runner injects an `http.<server>/.extraheader` config through
`GIT_CONFIG_*` environment variables), so `git fetch`, `git ls-remote`, and
`git clone` of other repositories the job token can read just work. Pushing
requires a personal access token stored as a secret, e.g.
`git push https://x-access-token:$DEPLOY_TOKEN@cairn.example.com/org/repo.git`.

## Secrets

Secrets are configured per repository (*Settings → Secrets*) or per owner
(user settings / organization settings) and are injected as environment
variables into every job of that repository. Repository secrets override owner
secrets with the same name. They are encrypted at rest with `CAIRN_SECRET_KEY`
and only sent to a runner that has been assigned a job for that repository.
Names must be valid environment variable names and may not start with `CAIRN_`
or `GITHUB_`.

## Log annotations

Lines starting with these prefixes are rendered specially in the log viewer:

- `##[group]Title` … `##[endgroup]` — collapsible section (the runner emits one per step)
- `##[error]message` — highlighted red
- `##[warning]message` — highlighted yellow

ANSI colours are rendered too.

## Not supported (yet)

`uses:` actions, expressions (`${{ }}`) beyond constant `if:` values, matrices,
`services:`, `container:` (accepted but steps run on the host with a warning),
artifacts/caching, concurrency groups, reusable workflows, `schedule` triggers,
environments/approvals. See the roadmap in the README.
