// User-assigned managed identity for the Cairn pods, federated to the AKS OIDC
// issuer so the Kubernetes ServiceAccount can exchange its projected token for
// Entra tokens — no client secret anywhere.
//
// The subject MUST match the ServiceAccount the chart creates:
//   system:serviceaccount:<namespace>:<serviceAccountName>
// (Helm values: serviceAccount.name, and the release namespace.)

@description('Managed identity name, e.g. cairn-app.')
param name string

param location string
param tags object = {}

@description('AKS OIDC issuer URL (aks.outputs.oidcIssuerUrl).')
param oidcIssuerUrl string

@description('Kubernetes namespace Cairn is installed into.')
param namespace string = 'cairn'

@description('Kubernetes ServiceAccount name (Helm value serviceAccount.name).')
param serviceAccountName string = 'cairn'

@description('Name of the federated identity credential.')
param federatedCredentialName string = 'cairn-serviceaccount'

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: name
  location: location
  tags: tags
}

resource federated 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2023-01-31' = {
  parent: identity
  name: federatedCredentialName
  properties: {
    issuer: oidcIssuerUrl
    subject: 'system:serviceaccount:${namespace}:${serviceAccountName}'
    audiences: [
      'api://AzureADTokenExchange'
    ]
  }
}

output id string = identity.id
output name string = identity.name
output clientId string = identity.properties.clientId
output principalId string = identity.properties.principalId
output federatedSubject string = federated.properties.subject
