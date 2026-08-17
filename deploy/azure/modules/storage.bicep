// Storage account + blob container for CI job logs (and future artifacts).
//
// Cairn authenticates with DefaultAzureCredential — i.e. the workload identity —
// so the app identity gets "Storage Blob Data Contributor" here. Nothing needs
// the account keys; they are only a fallback
// (AZURE_STORAGE_CONNECTION_STRING).

@description('Storage account name. 3-24 lowercase alphanumerics, globally unique.')
@minLength(3)
@maxLength(24)
param name string

param location string
param tags object = {}

@allowed([
  'Standard_LRS'
  'Standard_ZRS'
  'Standard_GRS'
  'Premium_LRS'
])
param skuName string = 'Standard_LRS'

@description('Blob container for Cairn objects (AZURE_STORAGE_CONTAINER).')
param containerName string = 'cairn'

@description('Object id of the app managed identity to grant blob data access to.')
param appIdentityPrincipalId string

@description('Blob soft-delete window, in days. Set 0 to disable.')
@minValue(0)
@maxValue(365)
param softDeleteRetentionDays int = 7

// Storage Blob Data Contributor — read/write/delete blobs, no control-plane rights.
var blobDataContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')

resource storage 'Microsoft.Storage/storageAccounts@2023-01-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: skuName
  }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: true
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Allow'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-01-01' = {
  parent: storage
  name: 'default'
  properties: {
    deleteRetentionPolicy: softDeleteRetentionDays > 0 ? {
      enabled: true
      days: max(softDeleteRetentionDays, 1)
    } : {
      enabled: false
    }
    containerDeleteRetentionPolicy: softDeleteRetentionDays > 0 ? {
      enabled: true
      days: max(softDeleteRetentionDays, 1)
    } : {
      enabled: false
    }
  }
}

resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-01-01' = {
  parent: blobService
  name: containerName
  properties: {
    publicAccess: 'None'
  }
}

resource blobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, appIdentityPrincipalId, blobDataContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: blobDataContributorRoleId
    principalId: appIdentityPrincipalId
    principalType: 'ServicePrincipal'
  }
}

output id string = storage.id
output name string = storage.name
output blobEndpoint string = storage.properties.primaryEndpoints.blob
output containerName string = container.name
