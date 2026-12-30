// Azure Container Registry (Basic) for the two images built from this repo.
// Admin user and anonymous pull are disabled; the Container App pulls with
// its user-assigned managed identity (AcrPull).
param location string
param name string

resource registry 'Microsoft.ContainerRegistry/registries@2025-04-01' = {
  name: name
  location: location
  sku: {
    name: 'Basic'
  }
  properties: {
    adminUserEnabled: false
    anonymousPullEnabled: false
    publicNetworkAccess: 'Enabled'
  }
}

output registryId string = registry.id
output registryName string = registry.name
output loginServer string = registry.properties.loginServer
