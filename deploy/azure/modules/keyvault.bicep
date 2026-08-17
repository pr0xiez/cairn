// Key Vault for Cairn's secrets (CAIRN_SECRET_KEY, DATABASE_URL, ...), read at
// runtime through the Secrets Store CSI driver.
//
// RBAC authorization rather than access policies: the app identity gets
// "Key Vault Secrets User" (read), and whoever runs deploy.sh needs
// "Key Vault Secrets Officer" (write) to seed values — pass their object id as
// operatorPrincipalId, or grant it yourself afterwards.

@description('Vault name. 3-24 alphanumerics and hyphens, must start with a letter, globally unique.')
@minLength(3)
@maxLength(24)
param name string

param location string
param tags object = {}

@description('Soft-delete window in days. The vault name stays reserved for this long after deletion.')
@minValue(7)
@maxValue(90)
param softDeleteRetentionInDays int = 7

@description('Purge protection makes deletes irreversible until the retention window ends. Cannot be turned off once on — leave false while you are still tearing environments down.')
param enablePurgeProtection bool = false

@description('Object id of the app managed identity (gets Key Vault Secrets User).')
param appIdentityPrincipalId string

@description('Optional object id that gets Key Vault Secrets Officer, e.g. the operator running deploy.sh.')
param operatorPrincipalId string = ''

@allowed([
  'User'
  'Group'
  'ServicePrincipal'
])
param operatorPrincipalType string = 'User'

// Key Vault Secrets User — read secret contents.
var secretsUserRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
// Key Vault Secrets Officer — read and write secrets.
var secretsOfficerRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7')

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: softDeleteRetentionInDays
    // The API rejects `false` here, so send nothing when it is off.
    enablePurgeProtection: enablePurgeProtection ? true : null
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Allow'
    }
  }
}

resource appRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, appIdentityPrincipalId, secretsUserRoleId)
  scope: vault
  properties: {
    roleDefinitionId: secretsUserRoleId
    principalId: appIdentityPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource officerWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(operatorPrincipalId)) {
  name: guid(vault.id, operatorPrincipalId, secretsOfficerRoleId)
  scope: vault
  properties: {
    roleDefinitionId: secretsOfficerRoleId
    principalId: operatorPrincipalId
    principalType: operatorPrincipalType
  }
}

output id string = vault.id
output name string = vault.name
output uri string = vault.properties.vaultUri
