// AKS cluster sized for Cairn.
//
// What is switched on and why:
//   oidcIssuerProfile + securityProfile.workloadIdentity
//       lets the Cairn ServiceAccount authenticate to Azure without secrets.
//   ingressProfile.webAppRouting
//       the managed NGINX ingress add-on. Its IngressClass is
//       "webapprouting.kubernetes.azure.com" — the chart's default.
//   addonProfiles.azureKeyvaultSecretsProvider
//       Secrets Store CSI driver + Azure Key Vault provider, with rotation.
//   addonProfiles.omsagent
//       container insights into the Log Analytics workspace.
//   storageProfile.diskCSIDriver + snapshotController
//       Azure Disk for the git repository volume, and VolumeSnapshot support
//       so the PVC can be backed up.

@description('Cluster name.')
param name string

param location string
param tags object = {}

@description('DNS prefix for the API server FQDN.')
param dnsPrefix string = name

@description('Kubernetes version, e.g. 1.30.4. Empty = whatever AKS defaults to.')
param kubernetesVersion string = ''

@description('System node pool size. Cairn forks git processes, so prefer CPU.')
param nodeVmSize string = 'Standard_D4s_v5'

@minValue(1)
param nodeCount int = 2

param enableAutoScaling bool = false

@minValue(1)
param minCount int = 2

@minValue(1)
param maxCount int = 5

@minValue(30)
param nodeOsDiskSizeGB int = 128

@description('Log Analytics workspace resource id for Container Insights.')
param logAnalyticsWorkspaceId string

@description('Deploy the Azure Key Vault Secrets Provider add-on.')
param enableKeyVaultSecretsProvider bool = true

@description('Availability zones for the system pool. Empty for regions without zones.')
param availabilityZones array = []

resource aks 'Microsoft.ContainerService/managedClusters@2024-02-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: 'Base'
    tier: 'Free'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    dnsPrefix: dnsPrefix
    kubernetesVersion: empty(kubernetesVersion) ? null : kubernetesVersion
    enableRBAC: true
    disableLocalAccounts: false
    oidcIssuerProfile: {
      enabled: true
    }
    securityProfile: {
      workloadIdentity: {
        enabled: true
      }
    }
    ingressProfile: {
      webAppRouting: {
        enabled: true
      }
    }
    addonProfiles: {
      azureKeyvaultSecretsProvider: {
        enabled: enableKeyVaultSecretsProvider
        config: enableKeyVaultSecretsProvider ? {
          enableSecretRotation: 'true'
          rotationPollInterval: '2m'
        } : null
      }
      omsagent: {
        enabled: true
        config: {
          logAnalyticsWorkspaceResourceID: logAnalyticsWorkspaceId
        }
      }
    }
    storageProfile: {
      diskCSIDriver: {
        enabled: true
      }
      fileCSIDriver: {
        enabled: true
      }
      snapshotController: {
        enabled: true
      }
    }
    agentPoolProfiles: [
      {
        name: 'system'
        mode: 'System'
        osType: 'Linux'
        osSKU: 'Ubuntu'
        type: 'VirtualMachineScaleSets'
        vmSize: nodeVmSize
        count: nodeCount
        enableAutoScaling: enableAutoScaling
        minCount: enableAutoScaling ? minCount : null
        maxCount: enableAutoScaling ? maxCount : null
        osDiskSizeGB: nodeOsDiskSizeGB
        osDiskType: 'Managed'
        availabilityZones: empty(availabilityZones) ? null : availabilityZones
      }
    ]
    networkProfile: {
      networkPlugin: 'azure'
      networkPluginMode: 'overlay'
      loadBalancerSku: 'standard'
      outboundType: 'loadBalancer'
    }
  }
}

output id string = aks.id
output name string = aks.name
output oidcIssuerUrl string = aks.properties.oidcIssuerProfile.issuerURL
output nodeResourceGroup string = aks.properties.nodeResourceGroup
// Identity that pulls images: it — not the cluster identity — needs AcrPull.
output kubeletPrincipalId string = aks.properties.identityProfile.kubeletidentity.objectId
