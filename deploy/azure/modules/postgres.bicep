// Azure Database for PostgreSQL flexible server.
//
// Both authentication modes are enabled:
//   * password auth for the bootstrap admin (and the simple DATABASE_URL path);
//   * Microsoft Entra auth so Cairn can connect passwordlessly with its
//     workload identity (DATABASE_AZURE_AD_AUTH=true).
//
// Network: public access with the "allow Azure services" firewall rule, which
// is the quickest thing that works from AKS. The hardened option is to drop
// that rule and use VNet integration (delegated subnet + private DNS zone) or
// a private endpoint; see deploy/README.md.

@description('Server name. 3-63 lowercase letters, numbers and hyphens; globally unique.')
@minLength(3)
@maxLength(63)
param name string

param location string
param tags object = {}

@description('Compute SKU. Standard_B2s (burstable) is fine for a team; move to Standard_D2ds_v5 (GeneralPurpose) under load.')
param skuName string = 'Standard_B2s'

@allowed([
  'Burstable'
  'GeneralPurpose'
  'MemoryOptimized'
])
param tier string = 'Burstable'

@allowed([
  '14'
  '15'
  '16'
])
param version string = '16'

@description('Storage in GB. Can be grown later, never shrunk.')
@minValue(32)
param storageSizeGB int = 32

@description('Point-in-time-restore window, in days.')
@minValue(7)
@maxValue(35)
param backupRetentionDays int = 7

param administratorLogin string = 'cairnadmin'

@secure()
param administratorLoginPassword string

@description('Database Cairn uses. Migrations run automatically at server startup.')
param databaseName string = 'cairn'

@description('Add the 0.0.0.0-0.0.0.0 rule that allows connections from Azure services (including AKS).')
param allowAzureServices bool = true

@description('Object id of an Entra principal to make server administrator. Empty = none.')
param entraAdminObjectId string = ''

@description('Display name of that principal (for a user-assigned identity, its resource name).')
param entraAdminName string = ''

@allowed([
  'User'
  'Group'
  'ServicePrincipal'
])
param entraAdminType string = 'ServicePrincipal'

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2023-12-01-preview' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: skuName
    tier: tier
  }
  properties: {
    version: version
    administratorLogin: administratorLogin
    administratorLoginPassword: administratorLoginPassword
    createMode: 'Create'
    storage: {
      storageSizeGB: storageSizeGB
      autoGrow: 'Enabled'
    }
    backup: {
      backupRetentionDays: backupRetentionDays
      geoRedundantBackup: 'Disabled'
    }
    highAvailability: {
      mode: 'Disabled'
    }
    authConfig: {
      activeDirectoryAuth: 'Enabled'
      passwordAuth: 'Enabled'
      tenantId: subscription().tenantId
    }
    network: {
      publicNetworkAccess: 'Enabled'
    }
  }
}

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-12-01-preview' = {
  parent: server
  name: databaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// 0.0.0.0-0.0.0.0 is the documented sentinel for "any Azure service", not a
// literal address. It is still a wide door — see the README for VNet integration.
resource allowAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2023-12-01-preview' = if (allowAzureServices) {
  parent: server
  name: 'AllowAllAzureServicesAndResources'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
  dependsOn: [
    database
  ]
}

// Making the workload identity a server administrator is the zero-touch route
// to passwordless auth. The least-privilege alternative — a plain role created
// with pgaadauth_create_principal — is in the README.
resource entraAdmin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2023-12-01-preview' = if (!empty(entraAdminObjectId)) {
  parent: server
  name: entraAdminObjectId
  properties: {
    principalType: entraAdminType
    principalName: entraAdminName
    tenantId: subscription().tenantId
  }
  dependsOn: [
    database
    allowAzure
  ]
}

output id string = server.id
output name string = server.name
output fqdn string = server.properties.fullyQualifiedDomainName
output administratorLogin string = server.properties.administratorLogin
output databaseName string = database.name
