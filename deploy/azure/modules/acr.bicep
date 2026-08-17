// Azure Container Registry for the cairn / cairn-runner images.
//
// Admin user stays disabled: images are pulled by the AKS kubelet identity
// (granted AcrPull in main.bicep) and pushed by `az acr build`, which
// authenticates with your own Entra credentials. No registry password exists,
// so none can leak.

@description('Registry name. 5-50 alphanumeric characters, globally unique.')
@minLength(5)
@maxLength(50)
param name string

param location string
param tags object = {}

@description('Basic is enough for a couple of images and supports ACR Tasks (az acr build).')
@allowed([
  'Basic'
  'Standard'
  'Premium'
])
param sku string = 'Basic'

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: sku
  }
  properties: {
    adminUserEnabled: false
    publicNetworkAccess: 'Enabled'
  }
}

output id string = registry.id
output name string = registry.name
output loginServer string = registry.properties.loginServer
