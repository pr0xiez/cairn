// Example parameter file.
//
//   az deployment group create -g cairn-rg -f deploy/azure/main.bicep \
//      -p deploy/azure/main.bicepparam
//
// Requires a recent Bicep CLI (`az bicep upgrade`). deploy.sh passes parameters
// on the command line instead, so this file is for people who prefer to keep
// the shape of an environment in source control — copy it per environment
// (main.prod.bicepparam, ...) and check it in. It holds no secrets: the password
// comes from the environment.

using './main.bicep'

// Prefix for every resource name; 3-9 characters (see main.bicep).
param name = 'cairn'

// Defaults to the resource group's location if you delete this line.
param location = 'eastus'

param tags = {
  application: 'cairn'
  environment: 'production'
  managedBy: 'bicep'
}

// Must match `helm -n <namespace>` and the chart's serviceAccount.name: the
// federated identity credential's subject is built from them.
param namespace = 'cairn'
param serviceAccountName = 'cairn'

// --- AKS -------------------------------------------------------------------
param aksNodeVmSize = 'Standard_D4s_v5'
param aksNodeCount = 2
param aksEnableAutoScaling = false
// param aksMinCount = 2
// param aksMaxCount = 5
// Zones the region actually offers, e.g. ['1', '2', '3'].
param aksAvailabilityZones = []
// Empty = the AKS default version for the region.
param kubernetesVersion = ''

// --- Container registry ----------------------------------------------------
param acrSku = 'Basic'

// --- PostgreSQL ------------------------------------------------------------
param postgresAdminLogin = 'cairnadmin'
// Never hard-code this. `export PG_ADMIN_PASSWORD=...` before deploying.
param postgresAdminPassword = readEnvironmentVariable('PG_ADMIN_PASSWORD', '')
param postgresSkuName = 'Standard_B2s'
param postgresTier = 'Burstable'
param postgresVersion = '16'
param postgresStorageGB = 32
param postgresBackupRetentionDays = 7
param postgresDatabaseName = 'cairn'
param postgresAllowAzureServices = true
// appIdentity | custom | none — see main.bicep.
param postgresEntraAdminMode = 'appIdentity'

// --- Storage ---------------------------------------------------------------
param storageSkuName = 'Standard_LRS'
param blobContainerName = 'cairn'
param blobSoftDeleteRetentionDays = 7

// --- Key Vault -------------------------------------------------------------
param deployKeyVault = true
param keyVaultPurgeProtection = false
// `az ad signed-in-user show --query id -o tsv` — grants that person
// "Key Vault Secrets Officer" so they can seed secrets.
param keyVaultOperatorPrincipalId = readEnvironmentVariable('KEYVAULT_OFFICER_OBJECT_ID', '')
param keyVaultOperatorPrincipalType = 'User'
