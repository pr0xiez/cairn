# Self-hosted runners

Cairn never executes CI on the server. Jobs run on **runners** you operate —
VMs, containers, Kubernetes pods, developer laptops, anything with Node ≥ 24,
git, and bash. Runners connect *outbound* to the server over HTTPS, so they can
live behind NAT and firewalls; the server never connects to a runner.

## How it works

1. An admin/owner clicks **New runner** (repository *Settings → Runners*,
   organization/user settings, or the site *Admin → Runners* page) and gets a
   **registration token** valid for one hour. The same is available via the
   API (`POST .../actions/runners/registration-token`).
2. `cairn-runner register` exchanges that token for a permanent **runner
   token**, saved to `<dir>/runner.json` (mode 0600). Registration is the only
   time the registration token is used.
3. `cairn-runner run` long-polls `POST /api/v1/runners/jobs/request`. The
   server holds the request open (default 25 s) and answers as soon as a
   matching job is queued — jobs start within a second, without a scheduler.
4. For each job the runner: checks out the commit into
   `<dir>/_work/<owner>/<repo>` (reused between jobs, cleaned with
   `git clean -ffdx`), runs the steps, streams the log in batches
   (`POST /jobs/:id/logs`), heartbeats every 10 s (`POST /jobs/:id/heartbeat`,
   which also carries cancellation requests), and finally reports the
   conclusion and per-step results (`POST /jobs/:id/complete`).
5. If a runner disappears mid-job (no heartbeat for
   `CAIRN_JOB_HEARTBEAT_TIMEOUT_SECONDS`, default 120), the server fails the
   job with a *runner lost* note. Runners silent for
   `CAIRN_RUNNER_OFFLINE_SECONDS` show as offline.

Job matching: a runner receives a job when the job's `runs-on` labels are a
subset of the runner's labels **and** the runner's scope covers the repository
(site → everything; owner → that user's/organization's repositories;
repository → that one). Oldest queued job first. Each runner executes one job
at a time — run several runner processes (or pods) for concurrency.

## Install

The runner is part of this repository — there is no separate package.

```sh
# on the runner machine
git clone <this repo> cairn && cd cairn && npm ci --omit=dev
node src/runner/cli.ts register --url https://cairn.example.com --token cairn_reg_… --name build-1 --labels docker,gpu
node src/runner/cli.ts run
```

or, using the container image built from the `runner` target of the
`Dockerfile`:

```sh
docker run -d --name cairn-runner --restart unless-stopped \
  -e CAIRN_URL=https://cairn.example.com \
  -e CAIRN_REGISTRATION_TOKEN=cairn_reg_… \
  -e CAIRN_RUNNER_NAME=build-1 \
  -e CAIRN_RUNNER_LABELS=docker,linux \
  -v cairn-runner:/home/runner/.cairn-runner \
  <registry>/cairn-runner:latest
```

`start` (the image's default command) registers on first boot when no
`runner.json` exists yet, then runs. Persist the config directory so restarts
don't create duplicate runners.

On AKS, enable `runners.enabled` in the Helm chart to run N runner pods
in-cluster (see `deploy/README.md`). Note that in-cluster runners have no
Docker daemon; use kaniko/buildah for image builds or a VM runner labelled
`docker`.

### CLI reference

```
cairn-runner register --url <server> --token <registration-token> [--name <name>] [--labels a,b] [--dir <dir>]
cairn-runner run [--dir <dir>] [--once] [--drain]
cairn-runner start          # register if needed (from env), then run
cairn-runner status         # show this runner as the server sees it
```

- `--once`: take one job, run it, exit — for one-shot / ephemeral runners
  (e.g. a Kubernetes Job per build).
- `--drain`: run until the queue is empty, then exit — batch mode.
- Environment defaults: `CAIRN_URL`, `CAIRN_REGISTRATION_TOKEN`,
  `CAIRN_RUNNER_NAME` (default hostname), `CAIRN_RUNNER_LABELS`,
  `CAIRN_RUNNER_DIR` (default `./.cairn-runner`).

Stop a runner with SIGINT/SIGTERM: it finishes (or cancels) the current job
first; a second signal forces exit.

## What runs where

- Steps execute directly on the runner host as the runner's user, with the
  runner's `PATH`. Install the toolchains your workflows need on the runner
  (Node, Python, Docker, .NET, …) or bake them into your runner image.
- Workspace: `<dir>/_work/<owner>/<repo>`; temp: `<dir>/_temp/<jobId>`.
- Secrets are delivered per job in the job payload and never written to disk
  by the runner.
- The job token (`CAIRN_TOKEN`) grants read access to the repository only
  while the job is in progress and is revoked at completion.

## Security notes

- Anyone who can push to a repository with runners can run arbitrary commands
  on those runners. Scope runners accordingly (repository-level runners for
  sensitive machines; site-wide runners only for trusted teams) and keep
  runners on isolated hosts/VNets.
- Runner tokens are secrets; rotate by removing the runner in the UI and
  registering again.
- Registration tokens expire after one hour and are single-scope.
