# Deploying Cairn

Everything needed to run Cairn on **Azure Kubernetes Service** with Azure-managed
data services — plus a Docker Compose file for people who do not want Kubernetes
at all.

| Path | What it is |
| --- | --- |
| `../Dockerfile` | Multi-stage build. `--target server` is the forge, `--target runner` is the CI runner. |
| `azure/main.bicep` + `azure/modules/` | ACR, AKS, PostgreSQL, Storage, Key Vault, managed identity, Log Analytics. |
| `azure/main.bicepparam` | Example parameter file. |
| `azure/deploy.sh` | Idempotent end-to-end: provision, build images in ACR, install the chart. |
| `helm/cairn/` | The Helm chart. `values.yaml` documents every setting. |
| `docker-compose.yml` + `.env.example` | Single-host deployment. |

Cairn is configured entirely through environment variables. The chart maps onto
them one for one, so [`docs/configuration.md`](../docs/configuration.md) is the
reference for anything below.

---

## Architecture

```
                    Microsoft Entra ID
                  (optional SSO, OIDC)
                            ^
                            | authorization code + PKCE
                            |
    git clone/push  +--------------------------------+
    browser ------->| Ingress: AKS app routing       |   TLS via cert-manager
        HTTPS       | (managed NGINX ingress class)  |   or a bring-your-own cert
                    +---------------+----------------+
                                    | ClusterIP :80 -> :3000
                                    v
                    +--------------------------------+
                    |  cairn  (StatefulSet, 1 pod)   |
                    |  hono HTTP + git smart HTTP    |
                    |  CI scheduler (in-process)     |
                    |  ServiceAccount + workload id  |
                    +--+----------+---------+--------+
                       |          |         |
        PVC (Azure     |          |         |  DefaultAzureCredential
        Disk, RWO)     |          |         |  (federated token, no secrets)
        bare repos <---+          |         +-----------------+
        /data                     |                           |
                                  v                           v
                 +-------------------------+   +---------------------------+
                 | Azure Database for      |   | Azure Blob Storage        |
                 | PostgreSQL (flexible)   |   | container "cairn"         |
                 | password OR Entra auth  |   | CI job logs               |
                 +-------------------------+   +---------------------------+

                    +--------------------------------+
                    |  Key Vault (optional)          |
                    |  secrets -> CSI driver -> env  |
                    +--------------------------------+

    CI runners poll the server for jobs (long-poll, outbound only):

      in-cluster Deployment (chart: runners.enabled)  ---+
      docker run cairn-runner on a VM                 ---+---> HTTPS /api/v1/runners
      bare metal: node src/runner/cli.ts start        ---+
```

Things that follow from this shape:

* **One server pod.** Repositories live on a ReadWriteOnce disk and the CI
  scheduler holds runner long-polls in memory. The chart pins `replicas: 1` and
  uses a StatefulSet so an upgrade stops the old pod before starting the new one
  (a Deployment would deadlock on Multi-Attach). Scale up, not out.
* **Runners are the horizontal part.** They hold no state, and they only ever
  make outbound requests — they can live anywhere that can reach the base URL.
* **No secrets in the pod, if you want it that way.** Workload identity covers
  Blob storage, Key Vault and (optionally) PostgreSQL.

---

## Prerequisites

* **Azure CLI** (`az`), signed in, with **Owner** or **User Access
  Administrator** on the target resource group — the templates create role
  assignments.
* **kubectl** and **helm** 3.x.
* **openssl** (for `openssl rand -hex 32`).
* **Docker is optional.** Images are built in Azure with `az acr build`, so no
  local daemon is needed. (If you do have Docker, `docker build --target server
  -t cairn .` works the same.)

Region quota for the node SKU (`Standard_D4s_v5` by default) is the usual first
surprise; `az vm list-usage -l <region> -o table` before you start.

---

## Quick start

```bash
export RG=cairn-rg
export LOCATION=eastus
export CAIRN_HOST=cairn.example.com
export PG_ADMIN_PASSWORD='<a strong password>'

./deploy/azure/deploy.sh
```

15 minutes later it prints the ingress IP. Point `CAIRN_HOST` at it, open the
site, and register the first account — it becomes the site administrator.

The script is re-runnable. It reuses the existing signing key (from Key Vault,
or from the cluster), rebuilds the images with a new tag, and rolls the chart
forward. `SKIP_INFRA=true`, `SKIP_BUILD=true` and `SKIP_HELM=true` let you run
only the part you care about. Every knob is listed in the header of
[`azure/deploy.sh`](azure/deploy.sh).

The rest of this document is the same thing done by hand, plus the parts the
script deliberately leaves to you (TLS, SSO, runners, passwordless Postgres).

---

## 1. Provision the infrastructure

```bash
az group create -n cairn-rg -l eastus

az deployment group create \
  -g cairn-rg -n cairn-infra \
  -f deploy/azure/main.bicep \
  -p name=cairn namespace=cairn serviceAccountName=cairn \
     postgresAdminPassword='<a strong password>'
```

What you get:

| Resource | Notes |
| --- | --- |
| Log Analytics workspace | Container Insights target. |
| Container Registry (Basic) | Admin user **disabled**; the AKS kubelet identity gets `AcrPull`. |
| AKS | Workload identity + OIDC issuer, app routing (managed NGINX), Key Vault CSI with rotation, monitoring, Disk CSI + snapshot controller. System pool: 2 x `Standard_D4s_v5`. |
| Managed identity `cairn-app` | Federated to `system:serviceaccount:cairn:cairn`. Holds *Storage Blob Data Contributor* and *Key Vault Secrets User*. |
| PostgreSQL flexible server 16 | `Standard_B2s` burstable, 32 GB, 7-day PITR, password **and** Entra auth, database `cairn`. |
| Storage account + `cairn` container | No public blob access, TLS 1.2 minimum, 7-day soft delete. |
| Key Vault | RBAC authorization, soft delete on. |

Useful parameters (all in `main.bicep`, with an example file in
`main.bicepparam`): `aksNodeVmSize`, `aksNodeCount`, `aksEnableAutoScaling` +
`aksMinCount`/`aksMaxCount`, `aksAvailabilityZones`, `postgresSkuName`/`postgresTier`,
`postgresStorageGB`, `postgresBackupRetentionDays`, `storageSkuName`,
`deployKeyVault`, `keyVaultPurgeProtection`.

Read the outputs back at any time:

```bash
az deployment group show -g cairn-rg -n cairn-infra --query properties.outputs -o jsonc
```

`acrLoginServer`, `aksName`, `aksOidcIssuerUrl`, `postgresFqdn`,
`postgresAdminLogin`, `storageAccountName`, `appIdentityClientId`,
`appIdentityPrincipalId`, `keyVaultName`, `resourceGroup` — these feed straight
into the chart.

### Bring your own infrastructure

Nothing in the chart requires this Bicep. It needs, at minimum:

* a Kubernetes cluster with an ingress controller (set `ingress.className`);
* a `DATABASE_URL` (or nothing at all — Cairn falls back to an embedded PGlite
  database on the PV, which is fine for evaluation);
* a StorageClass for the repository volume (`persistence.storageClass`).

Workload identity, Blob storage and Key Vault are all optional switches.

### Hardening the database network

The template opens the `0.0.0.0-0.0.0.0` firewall rule ("allow Azure services"),
which is the quickest thing that works from AKS and is wider than you want long
term. The hardened setup is VNet integration: deploy the flexible server into a
delegated subnet with a private DNS zone, put AKS in a peered VNet, and set
`postgresAllowAzureServices=false`. Cairn needs no changes — only the host in
`DATABASE_URL`.

---

## 2. Build and push the images

Both images come from one Dockerfile at the repository root:

```bash
ACR=$(az deployment group show -g cairn-rg -n cairn-infra \
      --query properties.outputs.acrName.value -o tsv)
TAG=$(git rev-parse --short HEAD)

az acr build -r "$ACR" -t "cairn:$TAG"        --target server -f Dockerfile .
az acr build -r "$ACR" -t "cairn-runner:$TAG" --target runner -f Dockerfile .
```

`az acr build` uploads the build context (minus `.dockerignore`) and builds
inside Azure, so no local Docker daemon and no `docker login` are involved.

Use immutable tags. `latest` with the chart's default `IfNotPresent` pull policy
means an upgrade can silently keep running the old image.

The runner image carries `git`, `node`, `bash`, `curl`, `jq`, `unzip`, `python3`
and `openssh-client`. If your pipelines need more, extend it:

```dockerfile
FROM myacr.azurecr.io/cairn-runner:abc1234
USER root
RUN apt-get update && apt-get install -y --no-install-recommends dotnet-sdk-8.0 \
 && rm -rf /var/lib/apt/lists/*
USER runner
```

---

## 3. DNS and TLS

```bash
az aks get-credentials -g cairn-rg -n cairn-aks
kubectl get svc -n app-routing-system nginx \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}'
```

Create an `A` record for your host pointing at that IP.

TLS, cheapest path — cert-manager with an ACME issuer:

```bash
helm repo add jetstack https://charts.jetstack.io && helm repo update
helm upgrade --install cert-manager jetstack/cert-manager \
  -n cert-manager --create-namespace --set crds.enabled=true

kubectl apply -f - <<'EOF'
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: you@example.com
    privateKeySecretRef:
      name: letsencrypt-prod
    solvers:
      - http01:
          ingress:
            ingressClassName: webapprouting.kubernetes.azure.com
EOF
```

Then install the chart with:

```
--set ingress.tls.enabled=true --set ingress.tls.clusterIssuer=letsencrypt-prod
```

Bringing your own certificate instead: create the TLS secret yourself and set
`ingress.tls.enabled=true --set ingress.tls.secretName=<your-secret>` with no
`clusterIssuer`. (App routing can also pull a certificate from Key Vault; if you
use that, add its annotations through `ingress.annotations`.)

The certificate must cover the exact host in `baseUrl` — git clients are far
less forgiving about certificate mismatches than browsers.

---

## 4. Install the chart

```bash
kubectl create namespace cairn

kubectl -n cairn create secret generic cairn-secrets \
  --from-literal=CAIRN_SECRET_KEY="$(openssl rand -hex 32)" \
  --from-literal=DATABASE_URL="postgres://cairnadmin:<password>@<postgresFqdn>:5432/cairn?sslmode=require"

helm upgrade --install cairn deploy/helm/cairn -n cairn \
  --set baseUrl=https://cairn.example.com \
  --set image.repository=$ACR.azurecr.io/cairn \
  --set image.tag=$TAG \
  --set runnerImage.repository=$ACR.azurecr.io/cairn-runner \
  --set runnerImage.tag=$TAG \
  --set existingSecret=cairn-secrets \
  --set azure.workloadIdentity.clientId=<appIdentityClientId> \
  --set azure.tenantId=<tenantId> \
  --set azure.storageAccount=<storageAccountName> \
  --set ingress.tls.enabled=true \
  --set ingress.tls.clusterIssuer=letsencrypt-prod
```

For anything beyond a demo, keep the settings in a values file
(`deploy.sh` writes one to `deploy/values.generated.yaml`) and use `-f`.

**Keep `CAIRN_SECRET_KEY` somewhere you can find it again.** It signs sessions
and CSRF tokens, and it encrypts CI secrets at rest — restoring a backup without
it means every stored CI secret is unreadable. If you leave it unset, Cairn
generates one into `/data/secret.key` on first boot, which ties it to that
volume.

Verify:

```bash
kubectl -n cairn rollout status statefulset/cairn
helm test cairn -n cairn          # curls /healthz and /readyz through the Service
```

Schema migrations run automatically at startup, before the HTTP listener opens —
that is what the chart's startup probe is covering.

### First login

* No `admin.username` set: **the first account to register becomes the site
  administrator**. Register yours immediately, then
  `--set auth.allowRegistration=false` if this is a private forge.
* Or bootstrap explicitly:

  ```
  --set admin.username=alice --set admin.email=alice@example.com
  # with CAIRN_ADMIN_PASSWORD in the secret
  ```

  The account is created if missing and promoted to admin on every start.
  (`admin` itself is a reserved username — pick another.)

---

## 5. Sign in with Microsoft (Entra ID)

Optional; local accounts work without it.

1. **Register the application** — Entra ID -> App registrations -> New
   registration.
   * Supported account types: *Single tenant* (unless you really want guests).
   * Redirect URI: **Web**, `https://cairn.example.com/login/azure/callback`
     (`<baseUrl>` + `/login/azure/callback`, exactly — scheme, host, and no
     trailing slash differences).
2. **Authentication** -> under *Implicit grant and hybrid flows*, tick **ID
   tokens**. Cairn uses the authorization code flow with PKCE and reads the ID
   token.
3. **Certificates & secrets** -> New client secret. Copy the *value*.
4. Optional: **Token configuration** -> Add groups claim (Security groups) if
   you want `CAIRN_ENTRA_ADMIN_GROUP_ID` to promote a group to site admins.
5. Put the secret in your Kubernetes secret and switch it on:

   ```bash
   kubectl -n cairn patch secret cairn-secrets --type merge \
     -p "{\"stringData\":{\"CAIRN_ENTRA_CLIENT_SECRET\":\"<secret value>\"}}"

   helm upgrade cairn deploy/helm/cairn -n cairn -f values.yaml \
     --set auth.entra.enabled=true \
     --set auth.entra.tenantId=<tenant-id> \
     --set auth.entra.clientId=<application-client-id> \
     --set auth.entra.allowedDomains={example.com} \
     --set auth.entra.adminGroupId=<group-object-id>
   ```

`auth.entra.autoCreate=false` requires accounts to exist locally with a matching
email before anyone can sign in with Microsoft.

### Sign-in credentials vs. workload identity

Sign-in uses its own `CAIRN_ENTRA_TENANT_ID` / `CAIRN_ENTRA_CLIENT_ID` /
`CAIRN_ENTRA_CLIENT_SECRET` variables, so they never collide with the
`AZURE_CLIENT_ID` / `AZURE_TENANT_ID` / `AZURE_FEDERATED_TOKEN_FILE` that the
workload identity webhook injects for the managed identity. Blob storage and
passwordless PostgreSQL keep authenticating as the managed identity while the
app registration only serves user sign-in. (If you ever set the generic
`AZURE_CLIENT_SECRET` in the pod, `DefaultAzureCredential` would prefer that
service principal — don't.)

---

## 6. CI runners

A runner registers once, then long-polls `POST /api/v1/runners/jobs/request`
(`ci.longPollSeconds`, 25s by default — keep it under the ingress read timeout)
and runs job steps as local processes.

Get a registration token in the UI: **Settings -> Runners -> New runner**, at
repository, organization/user or site level. Two things to know:

* tokens are valid for **one hour** and can be used repeatedly within it;
* every registration creates a **new** runner record. A restarted runner that
  lost its `runner.json` appears as a second runner; the old one flips to
  offline after `ci.runnerOfflineSeconds` and can be deleted.

### In the cluster

```bash
helm upgrade cairn deploy/helm/cairn -n cairn -f values.yaml \
  --set runners.enabled=true \
  --set runners.replicas=3 \
  --set runners.registrationToken=<token>
```

Or reference a secret you manage: `runners.registrationTokenSecret.name`.

Two caveats worth reading before you rely on this:

* **No Docker daemon.** `docker build` steps fail. Build images with
  [kaniko](https://github.com/GoogleContainerTools/kaniko) or `buildah` inside a
  step, or use a VM runner for those jobs.
* **Runner pods must reach `baseUrl`.** On registration the server hands back its
  own base URL and the runner switches to it; clone URLs in job payloads come
  from it too. `runners.serverUrl` only affects the very first call. If your
  cluster cannot resolve the public name, add a `hostAliases` entry (through
  `runners.podAnnotations`/a values override) or a CoreDNS rewrite pointing at
  the ingress controller.

### On a VM (or anywhere with Docker)

```bash
docker run -d --restart=always --name cairn-runner \
  -e CAIRN_URL=https://cairn.example.com \
  -e CAIRN_REGISTRATION_TOKEN=<token> \
  -e CAIRN_RUNNER_LABELS=vm,docker \
  -v cairn-runner:/home/runner/.cairn-runner \
  -v /var/run/docker.sock:/var/run/docker.sock \
  myacr.azurecr.io/cairn-runner:abc1234
```

Mounting the docker socket is what makes `docker build` work — it also gives
every job root on that host, so only do it on a machine dedicated to CI with
repositories you trust.

### Bare metal

Node 24, git, and a checkout of the repository:

```bash
node src/runner/cli.ts register --url https://cairn.example.com --token <token> \
  --labels windows,dotnet
node src/runner/cli.ts run          # or `start`, which registers if needed
```

`--once` runs a single job and exits; `--drain` empties the queue and exits —
both are handy for autoscaled/ephemeral runners. `CAIRN_RUNNER_DIR` sets where
`runner.json` and the `_work` checkouts live.

---

## 7. Passwordless PostgreSQL (Entra)

With `DATABASE_AZURE_AD_AUTH=true` Cairn ignores the password in `DATABASE_URL`
and fetches an access token for
`https://ossrdbms-aad.database.windows.net` with its workload identity. The
**user** in the URL must be the Entra principal name on the server.

1. Make sure the server has Entra auth enabled (the Bicep does) and that the
   identity can log in. The template's default `postgresEntraAdminMode=appIdentity`
   makes `cairn-app` a *server administrator*, which is broad. The
   least-privilege alternative is to leave it `none` and create a plain role:

   ```bash
   # connect as the password admin, then:
   psql "host=<postgresFqdn> user=cairnadmin dbname=postgres sslmode=require"
   ```
   ```sql
   select * from pgaadauth_create_principal('cairn-app', false, false);
   ```

2. **Grant it rights on the database** — this step is easy to miss. PostgreSQL
   16 does not let non-owners create objects in `public`, and Cairn creates its
   schema at boot:

   ```sql
   \c cairn
   grant connect on database cairn to "cairn-app";
   grant all on schema public to "cairn-app";
   -- simplest alternative, if you are happy for it to own the database:
   -- alter database cairn owner to "cairn-app";
   ```

3. Point Cairn at it:

   ```bash
   kubectl -n cairn patch secret cairn-secrets --type merge -p \
     "{\"stringData\":{\"DATABASE_URL\":\"postgres://cairn-app@<postgresFqdn>:5432/cairn?sslmode=require\"}}"

   helm upgrade cairn deploy/helm/cairn -n cairn -f values.yaml \
     --set azure.postgres.aadAuth=true
   ```

`cairn-app` is the *name of the managed identity* — that is the principal name
PostgreSQL knows it by. Tokens are refreshed automatically five minutes before
expiry.

---

## 8. Blob storage for job logs

Set `azure.storageAccount` (and optionally `azure.storageContainer`, default
`cairn`) and Cairn writes CI job logs to Blob Storage instead of the PV, using
workload identity — the Bicep already grants *Storage Blob Data Contributor* to
`cairn-app`. Leave the account empty to keep logs on the volume; that is
supported, it just competes with the repositories for disk.

If you cannot use workload identity, put a connection string in the
`AZURE_STORAGE_CONNECTION_STRING` key of your secret instead.

---

## 9. Key Vault (optional)

The AKS Key Vault Secrets Provider add-on can inject secrets instead of storing
them in Kubernetes:

```yaml
keyVault:
  enabled: true
  name: cairnkvabc123
  tenantId: <tenant-id>
  clientId: <appIdentityClientId>
  secrets:
    CAIRN_SECRET_KEY: cairn-secret-key
    DATABASE_URL: cairn-database-url
```

The chart creates a `SecretProviderClass`, mounts the CSI volume on the pod
(mounting is what triggers the sync), and the driver mirrors the values into a
Kubernetes Secret that the pod reads with `envFrom`. Key Vault entries are
applied **after** `existingSecret`, so they win on any key present in both.

Seed the vault:

```bash
az keyvault secret set --vault-name cairnkvabc123 --name cairn-secret-key --value "$(openssl rand -hex 32)"
az keyvault secret set --vault-name cairnkvabc123 --name cairn-database-url  --value "postgres://..."
```

You need *Key Vault Secrets Officer* to write; `deploy.sh` asks the Bicep to
grant it to whoever runs it.

---

## 10. Upgrades

```bash
TAG=$(git rev-parse --short HEAD)
az acr build -r "$ACR" -t "cairn:$TAG"        --target server -f Dockerfile .
az acr build -r "$ACR" -t "cairn-runner:$TAG" --target runner -f Dockerfile .

helm upgrade cairn deploy/helm/cairn -n cairn -f values.yaml --set image.tag=$TAG
kubectl -n cairn rollout status statefulset/cairn
```

* Database migrations run automatically at boot; there is no separate job.
* There **is** a gap in service: one replica means the pod stops before the new
  one starts (typically 20-40 seconds). Announce it, or do it out of hours.
* Runners are independent — upgrade them whenever
  (`kubectl -n cairn rollout restart deployment/cairn-runner`). A runner in the
  middle of a job finishes it first, up to
  `runners.terminationGracePeriodSeconds`.
* Rolling back: `helm rollback cairn` restores the previous image and values.
  Migrations are forward-only, so a rollback across a schema change needs a
  database restore too.

---

## 11. Backups

Three independent pieces of state:

| What | Where | How to back it up |
| --- | --- | --- |
| Bare git repositories | the PVC (Azure Disk) | Disk snapshots — `VolumeSnapshot` (the snapshot controller is enabled) or Azure Backup for AKS; Velero if you want it scheduled and off-cluster. |
| Metadata: users, repos, issues, PRs, CI | PostgreSQL | Built-in PITR, `postgresBackupRetentionDays` (7 by default, up to 35). `pg_dump` on a schedule for a copy you can take elsewhere. |
| CI job logs | Blob container (or the PVC) | Blob soft delete is on for 7 days; add versioning or a lifecycle rule if these matter. |
| `CAIRN_SECRET_KEY` | Key Vault / your secret store | Back it up with the same care as the database — the two are only useful together. |

A `VolumeSnapshot` of the repository volume:

```bash
kubectl -n cairn apply -f - <<'EOF'
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: cairn-data-2026-08-17
spec:
  volumeSnapshotClassName: csi-azuredisk-vsc
  source:
    persistentVolumeClaimName: data-cairn-0
EOF
```

(The PVC is named `data-<statefulset>-0`.) Restoring: create a PVC with
`dataSource` pointing at the snapshot, then install with
`persistence.existingClaim=<new-pvc>`.

Snapshots of a live git directory are crash-consistent, which git tolerates well
(objects are written before refs), but a quiesced snapshot — scale the
StatefulSet to 0 for a moment — is the belt-and-braces version.

---

## 12. Scaling

* **The server is one pod, by design** (see the architecture notes). Give it more
  CPU and memory instead: `resources.requests.cpu`, `resources.limits.memory`.
  Git operations are CPU- and disk-bound; the chart sets no CPU limit on purpose
  so a big `git pack-objects` can burst.
* **Disk**: `persistence.size` can be expanded in place (the AKS `managed-csi*`
  classes allow it) but never shrunk. `managed-csi-premium` is the default
  because packfile writes on Standard SSD are noticeably slower.
* **Database**: move from `Burstable`/`Standard_B2s` to `GeneralPurpose` when
  the connection pool (10 per pod) or CPU credits start to bite.
* **Runners scale horizontally** — that is where CI throughput comes from.
  `runners.replicas`, or a pool of VM runners with labels that workflows target.

---

## 13. Troubleshooting

```bash
kubectl -n cairn get pods,pvc,ingress
kubectl -n cairn logs -f statefulset/cairn          # JSON lines on stderr
kubectl -n cairn describe pod -l app.kubernetes.io/instance=cairn
kubectl -n cairn exec -it cairn-0 -- node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>r.text()).then(console.log)"
```

| Symptom | Likely cause |
| --- | --- |
| Pod `Running` but not ready | `/readyz` returns 503 — the database is unreachable. Check `DATABASE_URL`, the firewall rule, and `sslmode=require`. |
| `CreateContainerConfigError` | The Secret in `existingSecret` (or the Key Vault sync) does not exist yet. `kubectl -n cairn get secret`. |
| Pod stuck `ContainerCreating` with Multi-Attach | Two pods want the same RWO disk. Only ever run one replica; if an old pod is stuck terminating, delete it. |
| `413 Request Entity Too Large` on push | Ingress body limit. The chart sets `proxy-body-size: "0"` — check the annotation survived any overrides. |
| Push hangs then fails | `proxy-read-timeout` / `proxy-send-timeout` too low for a large pack. Raise `ingress.proxyReadTimeout`. |
| Runners flap between online and offline | `ci.longPollSeconds` (25s) is above the ingress read timeout, so the proxy cuts every poll. Keep long-poll well below it. |
| Runner exits with "Invalid or expired registration token" | Tokens live one hour. Mint a new one and restart the runner. |
| Runner shows offline but the pod is up | It cannot reach `baseUrl` (DNS or egress). Remember it switches to the server's base URL after registering. |
| Jobs fail with "runner lost" | The runner died mid-job, or heartbeats stopped for `ci.jobHeartbeatTimeoutSeconds` (120s). Check the runner pod logs. |
| `DefaultAzureCredential` failures for Blob/Postgres | Either the pod is missing the `azure.workload.identity/use` label / client-id annotation, or SSO's `CAIRN_ENTRA_CLIENT_SECRET` is hijacking the chain — see section 5. |
| Sessions log everyone out after a restart | `CAIRN_SECRET_KEY` is not set and the generated one was lost with the volume. |
| Image pull errors | The kubelet identity lost `AcrPull`. `az aks check-acr -g <rg> -n <aks> --acr <acr>.azurecr.io`. |

Metrics: `GET /metrics` (Prometheus text) exposes job/run/runner counts by
status. Turn on `serviceMonitor.enabled=true` if you run the Prometheus
Operator or Azure Monitor managed Prometheus. Container Insights is already
collecting the logs — query `ContainerLogV2` in the Log Analytics workspace.

---

## Without Kubernetes

`docker-compose.yml` runs PostgreSQL, the server and one runner on a single
host:

```bash
cd deploy
cp .env.example .env      # set POSTGRES_PASSWORD and CAIRN_SECRET_KEY
docker compose up -d
docker compose logs -f cairn
# then, once you have a registration token:
docker compose --profile runner up -d
```

Read the comments in `.env.example` about the hostname: `CAIRN_BASE_URL` has to
resolve both from your browser and from inside the runner container, so
`localhost` will not do.

## Local development

No containers needed at all — Node 24 runs the TypeScript sources directly:

```bash
npm install
npm run dev            # http://localhost:3000, embedded PGlite database
```

See the repository [README](../README.md) and
[`docs/configuration.md`](../docs/configuration.md).
