// =============================================================================
// Cairn on Azure — everything the Helm chart expects, in one deployment.
// =============================================================================
//
//   az group create -n cairn-rg -l eastus
//   az deployment group create -g cairn-rg -f deploy/azure/main.bicep \
//      -p name=cairn postgresAdminPassword=<strong-password>
//
// What it creates:
//   Log Analytics workspace        container insights for the cluster
//   Container Registry (Basic)     images, admin user disabled
//   AKS                            workload identity + OIDC issuer, managed
//                                  NGINX ingress (app routing), Key Vault CSI,
//                                  monitoring; kubelet identity gets AcrPull
//   Managed identity `<name>-app`  federated to the Cairn ServiceAccount
//   PostgreSQL flexible server     password + Entra auth, `cairn` database
//   Storage account + container    CI job logs; identity gets blob data access
//   Key Vault (optional)           RBAC; identity gets Key Vault Secrets User
//
// Role assignments need Owner or User Access Administrator on the resource
// group. Everything is idempotent: re-running updates in place, and role
// assignment names are guid()s derived from scope + principal + role.

targetScope = 'resourceGroup'

// -----------------------------------------------------------------------------
// General
// -----------------------------------------------------------------------------

@description('Name prefix for every resource. Kept short because ACR/storage/Key Vault names are built from it plus a 13-character uniqueness hash and are capped at 24 characters.')
@minLength(3)
@maxLength(9)
param name string = 'cairn'

@description('Azure region. Defaults to the resource group location.')
param location string = resourceGroup().location

@description('Tags applied to every resource.')
param tags object = {
  application: 'cairn'
  managedBy: 'bicep'
}

@description('Kubernetes namespace Cairn is installed into (must match `helm -n`).')
param namespace string = 'cairn'

@description('Kubernetes ServiceAccount name (must match the chart value serviceAccount.name).')
param serviceAccountName string = 'cairn'

// -----------------------------------------------------------------------------
// AKS
// -----------------------------------------------------------------------------

@description('Kubernetes version, e.g. 1.30.4. Empty means the AKS default for the region.')
param kubernetesVersion string = ''

@description('System node pool VM size.')
param aksNodeVmSize string = 'Standard_D4s_v5'

@minValue(1)
param aksNodeCount int = 2

param aksEnableAutoScaling bool = false

@minValue(1)
param aksMinCount int = 2

@minValue(1)
param aksMaxCount int = 5

@description('Availability zones for the system pool, e.g. ["1","2","3"]. Empty for regions without zones.')
param aksAvailabilityZones array = []

@description('Log Analytics retention in days.')
@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

// -----------------------------------------------------------------------------
// Container registry
// -----------------------------------------------------------------------------

@allowed([
  'Basic'
  'Standard'
  'Premium'
])
param acrSku string = 'Basic'

// -----------------------------------------------------------------------------
// PostgreSQL
// -----------------------------------------------------------------------------

param postgresAdminLogin string = 'cairnadmin'

@description('Password for the PostgreSQL administrator. Store it somewhere real — Key Vault, not a terminal history.')
@secure()
param postgresAdminPassword string

param postgresSkuName string = 'Standard_B2s'

@allowed([
  'Burstable'
  'GeneralPurpose'
  'MemoryOptimized'
])
param postgresTier string = 'Burstable'

@allowed([
  '14'
  '15'
  '16'
])
param postgresVersion string = '16'

@minValue(32)
param postgresStorageGB int = 32

@minValue(7)
@maxValue(35)
param postgresBackupRetentionDays int = 7

param postgresDatabaseName string = 'cairn'

@description('Allow connections from Azure services (the 0.0.0.0 firewall rule). Turn off once you move to VNet integration.')
param postgresAllowAzureServices bool = true

@description('''Who becomes the PostgreSQL Entra administrator:
  appIdentity — the Cairn managed identity, so DATABASE_AZURE_AD_AUTH works with no extra steps (it is a server admin, which is broad);
  custom      — the principal in postgresEntraAdminObjectId/Name;
  none        — nobody; create a least-privilege role later with pgaadauth_create_principal.''')
@allowed([
  'appIdentity'
  'custom'
  'none'
])
param postgresEntraAdminMode string = 'appIdentity'

param postgresEntraAdminObjectId string = ''
param postgresEntraAdminName string = ''

@allowed([
  'User'
  'Group'
  'ServicePrincipal'
])
param postgresEntraAdminType string = 'User'

// -----------------------------------------------------------------------------
// Storage
// -----------------------------------------------------------------------------

@allowed([
  'Standard_LRS'
  'Standard_ZRS'
  'Standard_GRS'
  'Premium_LRS'
])
param storageSkuName string = 'Standard_LRS'

param blobContainerName string = 'cairn'

@minValue(0)
@maxValue(365)
param blobSoftDeleteRetentionDays int = 7

// -----------------------------------------------------------------------------
// Key Vault
// -----------------------------------------------------------------------------

param deployKeyVault bool = true

@description('Purge protection is permanent once enabled — leave it off until the environment is.')
param keyVaultPurgeProtection bool = false

@minValue(7)
@maxValue(90)
param keyVaultSoftDeleteRetentionInDays int = 7

@description('Object id that should be able to write secrets (the operator running deploy.sh). `az ad signed-in-user show --query id -o tsv`.')
param keyVaultOperatorPrincipalId string = ''

@allowed([
  'User'
  'Group'
  'ServicePrincipal'
])
param keyVaultOperatorPrincipalType string = 'User'

// -----------------------------------------------------------------------------
// Derived names
// -----------------------------------------------------------------------------
// uniqueString is stable for a given resource group, so re-deploying reuses the
// same names. ACR and storage forbid hyphens; Key Vault allows them but the
// 24-character cap makes the compact form safer.

var suffix = uniqueString(resourceGroup().id)
var compact = toLower(replace(replace(name, '-', ''), '_', ''))

var acrName = take('${compact}acr${suffix}', 50)
var storageAccountName = take('${compact}st${suffix}', 24)
var keyVaultName = take('${compact}kv${suffix}', 24)
var postgresServerName = toLower('${name}-pg-${suffix}')
var aksClusterName = '${name}-aks'
var appIdentityName = '${name}-app'
var logAnalyticsName = '${name}-logs'

// AcrPull — the kubelet identity needs it to pull images.
var acrPullRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')

// -----------------------------------------------------------------------------
// Resources
// -----------------------------------------------------------------------------

resource logs 'Microsoft.OperationalInsights/workspaces@2022-10-01' = {
  name: logAnalyticsName
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: logRetentionDays
    features: {
      enableLogAccessUsingOnlyResourcePermissions: true
    }
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

module acr 'modules/acr.bicep' = {
  name: 'cairn-acr'
  params: {
    name: acrName
    location: location
    tags: tags
    sku: acrSku
  }
}

module aks 'modules/aks.bicep' = {
  name: 'cairn-aks'
  params: {
    name: aksClusterName
    location: location
    tags: tags
    dnsPrefix: aksClusterName
    kubernetesVersion: kubernetesVersion
    nodeVmSize: aksNodeVmSize
    nodeCount: aksNodeCount
    enableAutoScaling: aksEnableAutoScaling
    minCount: aksMinCount
    maxCount: aksMaxCount
    availabilityZones: aksAvailabilityZones
    logAnalyticsWorkspaceId: logs.id
    enableKeyVaultSecretsProvider: deployKeyVault
  }
}

// The federated credential needs the cluster's OIDC issuer, so this waits for AKS.
module appIdentity 'modules/identity.bicep' = {
  name: 'cairn-identity'
  params: {
    name: appIdentityName
    location: location
    tags: tags
    oidcIssuerUrl: aks.outputs.oidcIssuerUrl
    namespace: namespace
    serviceAccountName: serviceAccountName
  }
}

module storage 'modules/storage.bicep' = {
  name: 'cairn-storage'
  params: {
    name: storageAccountName
    location: location
    tags: tags
    skuName: storageSkuName
    containerName: blobContainerName
    appIdentityPrincipalId: appIdentity.outputs.principalId
    softDeleteRetentionDays: blobSoftDeleteRetentionDays
  }
}

var entraAdminObjectId = postgresEntraAdminMode == 'appIdentity' ? appIdentity.outputs.principalId : (postgresEntraAdminMode == 'custom' ? postgresEntraAdminObjectId : '')
var entraAdminName = postgresEntraAdminMode == 'appIdentity' ? appIdentity.outputs.name : postgresEntraAdminName
var entraAdminType = postgresEntraAdminMode == 'appIdentity' ? 'ServicePrincipal' : postgresEntraAdminType

module postgres 'modules/postgres.bicep' = {
  name: 'cairn-postgres'
  params: {
    name: postgresServerName
    location: location
    tags: tags
    skuName: postgresSkuName
    tier: postgresTier
    version: postgresVersion
    storageSizeGB: postgresStorageGB
    backupRetentionDays: postgresBackupRetentionDays
    administratorLogin: postgresAdminLogin
    administratorLoginPassword: postgresAdminPassword
    databaseName: postgresDatabaseName
    allowAzureServices: postgresAllowAzureServices
    entraAdminObjectId: entraAdminObjectId
    entraAdminName: entraAdminName
    entraAdminType: entraAdminType
  }
}

module keyVault 'modules/keyvault.bicep' = if (deployKeyVault) {
  name: 'cairn-keyvault'
  params: {
    name: keyVaultName
    location: location
    tags: tags
    softDeleteRetentionInDays: keyVaultSoftDeleteRetentionInDays
    enablePurgeProtection: keyVaultPurgeProtection
    appIdentityPrincipalId: appIdentity.outputs.principalId
    operatorPrincipalId: keyVaultOperatorPrincipalId
    operatorPrincipalType: keyVaultOperatorPrincipalType
  }
}

// AcrPull for the kubelet identity. Scoped to the registry, so it lives here
// rather than inside either module.
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: acrName
}

resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  // Role assignment names must be computable before deployment starts, so the guid uses the
  // cluster *name* rather than the kubelet identity's principal id (a runtime module output).
  name: guid(registry.id, aksClusterName, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: acrPullRoleId
    principalId: aks.outputs.kubeletPrincipalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    acr
  ]
}

// -----------------------------------------------------------------------------
// Outputs — deploy.sh reads these straight into Helm values.
// -----------------------------------------------------------------------------

output resourceGroup string = resourceGroup().name
output location string = location

output acrName string = acr.outputs.name
output acrLoginServer string = acr.outputs.loginServer

output aksName string = aks.outputs.name
output aksOidcIssuerUrl string = aks.outputs.oidcIssuerUrl
output aksNodeResourceGroup string = aks.outputs.nodeResourceGroup

output postgresFqdn string = postgres.outputs.fqdn
output postgresAdminLogin string = postgres.outputs.administratorLogin
output postgresDatabaseName string = postgres.outputs.databaseName
output postgresEntraAdmin string = entraAdminName

output storageAccountName string = storage.outputs.name
output storageContainerName string = storage.outputs.containerName

output appIdentityName string = appIdentity.outputs.name
output appIdentityClientId string = appIdentity.outputs.clientId
output appIdentityPrincipalId string = appIdentity.outputs.principalId
output appIdentityFederatedSubject string = appIdentity.outputs.federatedSubject

output keyVaultName string = deployKeyVault ? keyVault.?outputs.name ?? '' : ''
output keyVaultUri string = deployKeyVault ? keyVault.?outputs.uri ?? '' : ''

output tenantId string = subscription().tenantId
output namespace string = namespace
output serviceAccountName string = serviceAccountName
