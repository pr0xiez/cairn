# syntax=docker/dockerfile:1
#
# Cairn container images.
#
#   docker build -t cairn        --target server .   # the forge (web + git smart HTTP + API)
#   docker build -t cairn-runner --target runner .   # the CI runner
#
# Both stages share the `base` stage, so a single `az acr build` per target reuses
# the same dependency layer. Cairn has no build step: Node 24 runs the TypeScript
# sources directly (type stripping), so the image only needs the sources plus
# production dependencies.
#
# Node 24 is required (package.json "engines"). bookworm-slim gives us a Debian
# userland — mainly for a real `git`, which the server shells out to for every
# clone/fetch/push and which the runner needs to check out repositories.

ARG NODE_IMAGE=node:24-bookworm-slim


# ---------------------------------------------------------------------------
# base — runtime OS packages + production node_modules + application sources
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base

# npm_config_ignore_scripts is belt and braces: `--omit=dev` already skips the
# only package with an install script (esbuild, a transitive devDependency of
# vitest), but this guarantees no dependency lifecycle script ever runs here.
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    npm_config_ignore_scripts=true

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git \
      ca-certificates \
      tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first so the layer is cached until the lockfile changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npm cache clean --force

# Application sources. Everything Cairn needs at runtime lives under src/:
# the SQL migrations (src/db/migrations/*.sql, applied at boot) and the static
# web assets (src/web/static/*) are read relative to the source files.
COPY src ./src
# Rendered in-app at /docs/* (workflow syntax, runner guide, API, configuration).
COPY docs ./docs


# ---------------------------------------------------------------------------
# server — the Cairn forge (default target)
# ---------------------------------------------------------------------------
FROM base AS server

ENV NODE_ENV=production \
    CAIRN_DATA_DIR=/data \
    PORT=3000

# /data holds bare git repositories, the embedded PGlite database (when no
# DATABASE_URL is set), local object storage, merge scratch space and the
# generated secret.key. Mount a PersistentVolume here in Kubernetes.
#
# `node` is uid/gid 1000 in the official image — the Helm chart's
# runAsUser/fsGroup 1000 lines up with it.
RUN mkdir -p /data \
 && chown -R node:node /data

VOLUME ["/data"]
EXPOSE 3000
USER node

# Liveness for plain `docker run` / compose. Kubernetes uses the chart's probes
# instead and ignores this. No curl in the image — node's global fetch does it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini reaps the zombie `git` children the smart-HTTP endpoints spawn and
# forwards SIGTERM so the server's graceful shutdown actually runs.
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/server.ts"]


# ---------------------------------------------------------------------------
# runner — the self-hosted CI runner
# ---------------------------------------------------------------------------
# Job steps run *inside this image*, so whatever a workflow needs must be here.
# The base set below is deliberately small (bash/curl/jq/unzip/python3/ssh +
# git and node from the base stage). Extend it with your own Dockerfile
# (`FROM <acr>/cairn-runner:<tag>`) when your pipelines need toolchains.
#
# NOTE: there is no Docker daemon in this image. Steps that run `docker build`
# will fail. Build container images with kaniko/buildah in a step, or register a
# VM runner (see deploy/README.md).
FROM base AS runner

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash \
      curl \
      jq \
      unzip \
      python3 \
      openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --home-dir /home/runner --shell /bin/bash --uid 1001 runner

ENV HOME=/home/runner \
    CAIRN_RUNNER_DIR=/home/runner/.cairn-runner

# The runner keeps runner.json (its identity + token) and _work/<owner>/<repo>
# checkouts under CAIRN_RUNNER_DIR. Mount a volume there to survive restarts.
RUN mkdir -p /home/runner/.cairn-runner \
 && chown -R runner:runner /home/runner

WORKDIR /home/runner
USER runner

# `start` registers with CAIRN_URL + CAIRN_REGISTRATION_TOKEN on first boot
# (writing runner.json), then polls for jobs. If runner.json already exists it
# skips registration and goes straight to the job loop.
#
# Absolute path on purpose: WORKDIR is the runner's home, not /app.
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/src/runner/cli.ts", "start"]
