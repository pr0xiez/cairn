#!/usr/bin/env bash
# =============================================================================
# Cairn on AKS — one-shot, re-runnable deployment.
# =============================================================================
#
# Provisions the Azure resources with Bicep, builds both container images in the
# cloud with `az acr build` (no local Docker needed), and installs the Helm
# chart. Every step is idempotent: run it again after changing a value, or to
# roll out a new image, and it converges rather than duplicating anything.
#
#   export RG=cairn-rg
#   export LOCATION=eastus
#   export CAIRN_HOST=cairn.example.com
#   export PG_ADMIN_PASSWORD='<a strong password>'
#   ./deploy/azure/deploy.sh
#
# Required:
#   RG                    resource group (created if missing)
#   CAIRN_HOST            public DNS name Cairn will be served on
#   PG_ADMIN_PASSWORD     PostgreSQL administrator password
#
# Optional:
#   LOCATION              Azure region (default eastus; ignored if RG exists)
#   NAME                  resource name prefix, 3-9 chars (default cairn)
#   NAMESPACE             Kubernetes namespace (default cairn)
#   RELEASE               Helm release name (default cairn)
#   TAG                   image tag (default: short git SHA, else a timestamp)
#   CAIRN_SECRET_KEY      64 hex chars; generated and remembered if unset
#   CAIRN_BASE_URL        override the derived https://$CAIRN_HOST
#   TLS_CLUSTER_ISSUER    cert-manager ClusterIssuer for automatic certificates
#   TLS_SECRET_NAME       existing TLS secret to use instead (default cairn-tls)
#   ADMIN_USER/ADMIN_EMAIL/ADMIN_PASSWORD   bootstrap site administrator
#   ENTRA_TENANT_ID/ENTRA_CLIENT_ID/ENTRA_CLIENT_SECRET   "Sign in with Microsoft"
#   ENTRA_ADMIN_GROUP_ID  Entra group whose members become site admins
#   AAD_POSTGRES=true     passwordless PostgreSQL (read the README first —
#                         the identity still needs a GRANT on the schema)
#   STORAGE=false         keep CI logs on the PV instead of Blob storage
#   DEPLOY_KEY_VAULT=false        skip Key Vault
#   RUNNERS=true          also install in-cluster CI runners
#   RUNNER_REGISTRATION_TOKEN     token for those runners (Settings -> Runners)
#   SKIP_INFRA=true       skip the Bicep deployment (reuse what is there)
#   SKIP_BUILD=true       skip `az acr build`
#   SKIP_HELM=true        stop before installing the chart
#
# Needs: az (logged in), kubectl, helm, openssl. Creating the role assignments
# requires Owner or User Access Administrator on the resource group.
# =============================================================================

set -euo pipefail

# -----------------------------------------------------------------------------
# Inputs
# -----------------------------------------------------------------------------
RG="${RG:?set RG to the resource group name}"
CAIRN_HOST="${CAIRN_HOST:?set CAIRN_HOST to the public DNS name, e.g. cairn.example.com}"
LOCATION="${LOCATION:-eastus}"
NAME="${NAME:-cairn}"
NAMESPACE="${NAMESPACE:-cairn}"
RELEASE="${RELEASE:-cairn}"
SERVICE_ACCOUNT="${SERVICE_ACCOUNT:-cairn}"
DEPLOYMENT_NAME="${DEPLOYMENT_NAME:-cairn-infra}"

TLS_SECRET_NAME="${TLS_SECRET_NAME:-cairn-tls}"
TLS_CLUSTER_ISSUER="${TLS_CLUSTER_ISSUER:-}"
AAD_POSTGRES="${AAD_POSTGRES:-false}"
STORAGE="${STORAGE:-true}"
DEPLOY_KEY_VAULT="${DEPLOY_KEY_VAULT:-true}"
RUNNERS="${RUNNERS:-false}"
RUNNER_REGISTRATION_TOKEN="${RUNNER_REGISTRATION_TOKEN:-}"
SKIP_INFRA="${SKIP_INFRA:-false}"
SKIP_BUILD="${SKIP_BUILD:-false}"
SKIP_HELM="${SKIP_HELM:-false}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CHART_DIR="${REPO_ROOT}/deploy/helm/cairn"
VALUES_FILE="${VALUES_FILE:-${REPO_ROOT}/deploy/values.generated.yaml}"

# TLS on by default when a certificate source is configured; otherwise plain
# HTTP, which is fine for a first look and unacceptable for real credentials.
if [ -n "${TLS_CLUSTER_ISSUER}" ] || [ "${TLS_ENABLED:-}" = "true" ]; then
  TLS_ENABLED=true
  SCHEME=https
else
  TLS_ENABLED=false
  SCHEME=http
fi
BASE_URL="${CAIRN_BASE_URL:-${SCHEME}://${CAIRN_HOST}}"

# -----------------------------------------------------------------------------
# Helpers
# -----------------------------------------------------------------------------
step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*" >&2; exit 1; }

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but not on PATH"; }

# Percent-encode a string for use in a URL (pure bash — no python/jq needed).
urlencode() {
  local s="$1" out="" c i
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9.~_-]) out+="$c" ;;
      *) out+="$(printf '%%%02X' "'$c")" ;;
    esac
  done
  printf '%s' "$out"
}

need_cmd az
need_cmd kubectl
need_cmd helm
need_cmd openssl
az account show >/dev/null 2>&1 || die "not signed in — run 'az login'"

# Image tag: the commit if this is a git checkout, otherwise a timestamp. Never
# "latest": a mutable tag plus IfNotPresent means rollouts silently do nothing.
if [ -z "${TAG:-}" ]; then
  if git -C "${REPO_ROOT}" rev-parse --short HEAD >/dev/null 2>&1; then
    TAG="$(git -C "${REPO_ROOT}" rev-parse --short HEAD)"
  else
    TAG="$(date -u +%Y%m%d%H%M%S)"
  fi
fi

step "Cairn deployment"
info "subscription   $(az account show --query name -o tsv)"
info "resource group ${RG} (${LOCATION})"
info "base URL       ${BASE_URL}"
info "image tag      ${TAG}"

# -----------------------------------------------------------------------------
# 1. Resource group
# -----------------------------------------------------------------------------
step "Resource group"
if az group show -n "${RG}" >/dev/null 2>&1; then
  info "${RG} already exists"
else
  az group create -n "${RG}" -l "${LOCATION}" -o none
  info "created ${RG}"
fi

# -----------------------------------------------------------------------------
# 2. Infrastructure (Bicep)
# -----------------------------------------------------------------------------
if [ "${SKIP_INFRA}" != "true" ]; then
  : "${PG_ADMIN_PASSWORD:?set PG_ADMIN_PASSWORD (or SKIP_INFRA=true to reuse existing infrastructure)}"
  step "Infrastructure (Bicep)"
  info "this takes 10-15 minutes the first time (AKS and PostgreSQL dominate)"

  # Give the operator running this script write access to Key Vault so the
  # secret-key step below can store things there.
  OFFICER_ID="${KEYVAULT_OFFICER_OBJECT_ID:-$(az ad signed-in-user show --query id -o tsv 2>/dev/null || true)}"
  OFFICER_TYPE="User"
  if [ -z "${OFFICER_ID}" ]; then
    # Service principal / managed identity contexts have no signed-in user.
    OFFICER_ID="$(az account show --query user.name -o tsv 2>/dev/null || true)"
    OFFICER_ID="$(az ad sp show --id "${OFFICER_ID}" --query id -o tsv 2>/dev/null || true)"
    OFFICER_TYPE="ServicePrincipal"
  fi

  az deployment group create \
    --resource-group "${RG}" \
    --name "${DEPLOYMENT_NAME}" \
    --template-file "${SCRIPT_DIR}/main.bicep" \
    --parameters \
      name="${NAME}" \
      location="${LOCATION}" \
      namespace="${NAMESPACE}" \
      serviceAccountName="${SERVICE_ACCOUNT}" \
      postgresAdminPassword="${PG_ADMIN_PASSWORD}" \
      deployKeyVault="${DEPLOY_KEY_VAULT}" \
      keyVaultOperatorPrincipalId="${OFFICER_ID}" \
      keyVaultOperatorPrincipalType="${OFFICER_TYPE}" \
    --output none
  info "deployment ${DEPLOYMENT_NAME} complete"
else
  step "Infrastructure (skipped)"
fi

# -----------------------------------------------------------------------------
# 3. Read the deployment outputs
# -----------------------------------------------------------------------------
step "Reading deployment outputs"
OUTPUT_QUERY="[
  properties.outputs.acrName.value,
  properties.outputs.acrLoginServer.value,
  properties.outputs.aksName.value,
  properties.outputs.postgresFqdn.value,
  properties.outputs.postgresAdminLogin.value,
  properties.outputs.postgresDatabaseName.value,
  properties.outputs.storageAccountName.value,
  properties.outputs.storageContainerName.value,
  properties.outputs.keyVaultName.value,
  properties.outputs.appIdentityName.value,
  properties.outputs.appIdentityClientId.value,
  properties.outputs.tenantId.value
]"

if ! IFS=$'\t' read -r ACR_NAME ACR_LOGIN_SERVER AKS_NAME PG_FQDN PG_ADMIN_LOGIN PG_DB \
  STORAGE_ACCOUNT STORAGE_CONTAINER KEY_VAULT_NAME APP_IDENTITY_NAME APP_CLIENT_ID TENANT_ID \
  < <(az deployment group show -g "${RG}" -n "${DEPLOYMENT_NAME}" --query "${OUTPUT_QUERY}" -o tsv); then
  die "could not read deployment ${DEPLOYMENT_NAME} in ${RG} — run without SKIP_INFRA first"
fi

[ -n "${ACR_LOGIN_SERVER}" ] || die "could not read the deployment outputs — was ${DEPLOYMENT_NAME} deployed into ${RG}?"
info "registry   ${ACR_LOGIN_SERVER}"
info "cluster    ${AKS_NAME}"
info "postgres   ${PG_FQDN}/${PG_DB}"
info "storage    ${STORAGE_ACCOUNT}/${STORAGE_CONTAINER}"
info "identity   ${APP_IDENTITY_NAME} (${APP_CLIENT_ID})"
if [ -n "${KEY_VAULT_NAME}" ]; then info "key vault  ${KEY_VAULT_NAME}"; fi

# -----------------------------------------------------------------------------
# 4. Cluster credentials
# -----------------------------------------------------------------------------
step "Cluster credentials"
az aks get-credentials -g "${RG}" -n "${AKS_NAME}" --overwrite-existing -o none
kubectl cluster-info >/dev/null || die "kubectl cannot reach the cluster"
info "kubectl context: $(kubectl config current-context)"

# -----------------------------------------------------------------------------
# 5. Build the images in ACR (no local Docker required)
# -----------------------------------------------------------------------------
if [ "${SKIP_BUILD}" != "true" ]; then
  step "Building images with az acr build"
  info "context ${REPO_ROOT} (see .dockerignore), tag ${TAG}"
  ( cd "${REPO_ROOT}" && az acr build \
      --registry "${ACR_NAME}" \
      --image "cairn:${TAG}" \
      --target server \
      --file Dockerfile \
      . )
  ( cd "${REPO_ROOT}" && az acr build \
      --registry "${ACR_NAME}" \
      --image "cairn-runner:${TAG}" \
      --target runner \
      --file Dockerfile \
      . )
  info "pushed ${ACR_LOGIN_SERVER}/cairn:${TAG} and ${ACR_LOGIN_SERVER}/cairn-runner:${TAG}"
else
  step "Image build (skipped)"
fi

# -----------------------------------------------------------------------------
# 6. Namespace
# -----------------------------------------------------------------------------
step "Namespace ${NAMESPACE}"
kubectl create namespace "${NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
info "ready"

# -----------------------------------------------------------------------------
# 7. CAIRN_SECRET_KEY
# -----------------------------------------------------------------------------
# Order matters: reuse before generating. Rotating this key makes every stored
# CI secret unreadable, so a re-run must never quietly mint a new one.
step "Signing key"
SECRET_NAME="${RELEASE}-secrets"
KEY_SOURCE=""
if [ -n "${CAIRN_SECRET_KEY:-}" ]; then
  KEY_SOURCE="the environment"
elif [ -n "${KEY_VAULT_NAME}" ] && CAIRN_SECRET_KEY="$(az keyvault secret show --vault-name "${KEY_VAULT_NAME}" --name cairn-secret-key --query value -o tsv 2>/dev/null)" && [ -n "${CAIRN_SECRET_KEY}" ]; then
  KEY_SOURCE="Key Vault ${KEY_VAULT_NAME}"
elif SECRET_KEY_B64="$(kubectl -n "${NAMESPACE}" get secret "${SECRET_NAME}" -o jsonpath='{.data.CAIRN_SECRET_KEY}' 2>/dev/null)" \
  && [ -n "${SECRET_KEY_B64}" ] \
  && CAIRN_SECRET_KEY="$(printf '%s' "${SECRET_KEY_B64}" | openssl base64 -d -A)" \
  && [ -n "${CAIRN_SECRET_KEY}" ]; then
  # openssl rather than base64(1): -d/-D differ between GNU and BSD.
  KEY_SOURCE="the existing Kubernetes secret"
else
  CAIRN_SECRET_KEY="$(openssl rand -hex 32)"
  KEY_SOURCE="a fresh openssl rand -hex 32"
fi
info "using the key from ${KEY_SOURCE}"

if [ -n "${KEY_VAULT_NAME}" ]; then
  if az keyvault secret set --vault-name "${KEY_VAULT_NAME}" --name cairn-secret-key --value "${CAIRN_SECRET_KEY}" -o none 2>/dev/null; then
    info "stored in Key Vault ${KEY_VAULT_NAME} as 'cairn-secret-key'"
  else
    warn "could not write to Key Vault ${KEY_VAULT_NAME} — you probably need the 'Key Vault Secrets Officer' role. Back the key up yourself."
  fi
else
  warn "no Key Vault: back up CAIRN_SECRET_KEY somewhere safe. Losing it makes stored CI secrets unreadable."
fi

# -----------------------------------------------------------------------------
# 8. Kubernetes secret
# -----------------------------------------------------------------------------
# Built with kubectl rather than Helm values, so nothing sensitive is written to
# disk or kept in the Helm release history.
step "Secret ${SECRET_NAME}"
if [ "${AAD_POSTGRES}" = "true" ]; then
  # Passwordless: the user is the managed identity and pg gets an access token.
  DATABASE_URL="postgres://${APP_IDENTITY_NAME}@${PG_FQDN}:5432/${PG_DB}?sslmode=require"
  info "Entra (passwordless) PostgreSQL as ${APP_IDENTITY_NAME}"
else
  if [ -z "${PG_ADMIN_PASSWORD:-}" ]; then
    die "PG_ADMIN_PASSWORD is needed to build DATABASE_URL (or set AAD_POSTGRES=true)"
  fi
  DATABASE_URL="postgres://${PG_ADMIN_LOGIN}:$(urlencode "${PG_ADMIN_PASSWORD}")@${PG_FQDN}:5432/${PG_DB}?sslmode=require"
  info "password PostgreSQL as ${PG_ADMIN_LOGIN}"
fi

SECRET_ARGS=(
  "--from-literal=CAIRN_SECRET_KEY=${CAIRN_SECRET_KEY}"
  "--from-literal=DATABASE_URL=${DATABASE_URL}"
)
if [ -n "${ENTRA_CLIENT_SECRET:-}" ]; then
  SECRET_ARGS+=("--from-literal=CAIRN_ENTRA_CLIENT_SECRET=${ENTRA_CLIENT_SECRET}")
fi
if [ -n "${ADMIN_PASSWORD:-}" ]; then
  SECRET_ARGS+=("--from-literal=CAIRN_ADMIN_PASSWORD=${ADMIN_PASSWORD}")
fi

kubectl -n "${NAMESPACE}" create secret generic "${SECRET_NAME}" \
  "${SECRET_ARGS[@]}" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
info "applied ($(( ${#SECRET_ARGS[@]} )) keys)"

if [ -n "${RUNNER_REGISTRATION_TOKEN}" ]; then
  kubectl -n "${NAMESPACE}" create secret generic "${RELEASE}-runner-token" \
    --from-literal="CAIRN_REGISTRATION_TOKEN=${RUNNER_REGISTRATION_TOKEN}" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  info "applied ${RELEASE}-runner-token"
elif [ "${RUNNERS}" = "true" ] && ! kubectl -n "${NAMESPACE}" get secret "${RELEASE}-runner-token" >/dev/null 2>&1; then
  # The chart would reference a Secret that does not exist and the pods would
  # never start. Tokens come from Settings -> Runners and last one hour.
  die "RUNNERS=true needs RUNNER_REGISTRATION_TOKEN (Settings -> Runners -> New runner; valid for one hour)"
fi

# -----------------------------------------------------------------------------
# 9. Helm values
# -----------------------------------------------------------------------------
step "Writing ${VALUES_FILE}"
{
  echo "# Generated by deploy/azure/deploy.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)."
  echo "# Safe to read and to commit: secrets live in the Kubernetes secret"
  echo "# \"${SECRET_NAME}\", not here. Re-running the script overwrites it."
  echo "# Hand-edit deploy/values.override.yaml instead and pass it with -f."
  echo ""
  echo "baseUrl: ${BASE_URL}"
  echo ""
  echo "image:"
  echo "  repository: ${ACR_LOGIN_SERVER}/cairn"
  echo "  tag: \"${TAG}\""
  echo "runnerImage:"
  echo "  repository: ${ACR_LOGIN_SERVER}/cairn-runner"
  echo "  tag: \"${TAG}\""
  echo ""
  echo "serviceAccount:"
  echo "  create: true"
  echo "  name: ${SERVICE_ACCOUNT}"
  echo ""
  echo "existingSecret: ${SECRET_NAME}"
  echo ""
  echo "azure:"
  echo "  workloadIdentity:"
  echo "    enabled: true"
  echo "    clientId: \"${APP_CLIENT_ID}\""
  echo "  tenantId: \"${TENANT_ID}\""
  if [ "${STORAGE}" = "true" ]; then
    echo "  storageAccount: ${STORAGE_ACCOUNT}"
    echo "  storageContainer: ${STORAGE_CONTAINER}"
  else
    echo "  storageAccount: \"\""
  fi
  echo "  postgres:"
  echo "    aadAuth: ${AAD_POSTGRES}"
  echo ""
  echo "ingress:"
  echo "  enabled: true"
  echo "  className: webapprouting.kubernetes.azure.com"
  echo "  host: ${CAIRN_HOST}"
  echo "  tls:"
  echo "    enabled: ${TLS_ENABLED}"
  echo "    secretName: ${TLS_SECRET_NAME}"
  echo "    clusterIssuer: \"${TLS_CLUSTER_ISSUER}\""
  if [ -n "${ADMIN_USER:-}" ]; then
    echo ""
    echo "admin:"
    echo "  username: ${ADMIN_USER}"
    echo "  email: \"${ADMIN_EMAIL:-}\""
  fi
  if [ -n "${ENTRA_CLIENT_ID:-}" ]; then
    echo ""
    echo "auth:"
    echo "  entra:"
    echo "    enabled: true"
    echo "    tenantId: \"${ENTRA_TENANT_ID:-${TENANT_ID}}\""
    echo "    clientId: \"${ENTRA_CLIENT_ID}\""
    echo "    adminGroupId: \"${ENTRA_ADMIN_GROUP_ID:-}\""
  fi
  if [ "${RUNNERS}" = "true" ]; then
    echo ""
    echo "runners:"
    echo "  enabled: true"
    echo "  replicas: ${RUNNER_REPLICAS:-2}"
    echo "  registrationTokenSecret:"
    echo "    name: ${RELEASE}-runner-token"
    echo "    key: CAIRN_REGISTRATION_TOKEN"
  fi
} > "${VALUES_FILE}"
info "written"

# -----------------------------------------------------------------------------
# 10. Install / upgrade the chart
# -----------------------------------------------------------------------------
if [ "${SKIP_HELM}" = "true" ]; then
  step "Helm (skipped)"
  info "install it yourself with:"
  info "  helm upgrade --install ${RELEASE} ${CHART_DIR} -n ${NAMESPACE} --create-namespace -f ${VALUES_FILE}"
  exit 0
fi

step "helm upgrade --install ${RELEASE}"
if ! helm upgrade --install "${RELEASE}" "${CHART_DIR}" \
  --namespace "${NAMESPACE}" \
  --create-namespace \
  --values "${VALUES_FILE}" \
  ${EXTRA_HELM_ARGS:-} \
  --wait --timeout 10m; then
  warn "helm did not report success. The pod may still be starting (first boot runs migrations)."
  warn "  kubectl -n ${NAMESPACE} get pods"
  warn "  kubectl -n ${NAMESPACE} logs statefulset/${RELEASE}"
  warn "  kubectl -n ${NAMESPACE} describe pod -l app.kubernetes.io/instance=${RELEASE}"
  exit 1
fi

# -----------------------------------------------------------------------------
# 11. Where to point DNS
# -----------------------------------------------------------------------------
step "Ingress"
INGRESS_IP="$(kubectl get svc -n app-routing-system nginx -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || true)"
if [ -z "${INGRESS_IP}" ]; then
  INGRESS_IP="$(kubectl -n "${NAMESPACE}" get ingress "${RELEASE}" -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || true)"
fi

if [ -n "${INGRESS_IP}" ]; then
  info "ingress controller IP: ${INGRESS_IP}"
  info "create an A record:    ${CAIRN_HOST}  ->  ${INGRESS_IP}"
else
  warn "the ingress controller has no external IP yet; check again with:"
  warn "  kubectl get svc -n app-routing-system nginx"
fi

cat <<EOF

Cairn is deployed.

  URL           ${BASE_URL}
  Namespace     ${NAMESPACE}
  Release       ${RELEASE}
  Image         ${ACR_LOGIN_SERVER}/cairn:${TAG}

Next:
  1. Point ${CAIRN_HOST} at the ingress IP above.
  2. Open ${BASE_URL} and create the first account — it becomes the site admin.
  3. Turn off open registration once your users are in:
       helm upgrade ${RELEASE} ${CHART_DIR} -n ${NAMESPACE} -f ${VALUES_FILE} \\
         --set auth.allowRegistration=false
  4. Add a runner: Settings -> Runners -> New runner, then re-run this script
     with RUNNERS=true RUNNER_REGISTRATION_TOKEN=<token>.

Useful:
  kubectl -n ${NAMESPACE} logs -f statefulset/${RELEASE}
  kubectl -n ${NAMESPACE} get pods,pvc,ingress
  helm test ${RELEASE} -n ${NAMESPACE}
EOF
