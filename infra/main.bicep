// Stage 1 (subscription scope): everything EXCEPT the Container App.
// Creates the resource group, Log Analytics, Container Apps Environment,
// Container Registry, Storage Account (drawings) and the app's user-assigned
// managed identity with AcrPull + Storage Blob Data Contributor.
// Images are then built into the registry, and stage 2 (app.bicep) deploys
// the Container App itself.
targetScope = 'subscription'

@description('Azure region for all resources')
param location string = 'uksouth'

@description('Resource group name')
param resourceGroupName string = 'rg-excalidraw'

@description('Stable unique suffix for resource names (lowercase alphanumeric, 4-8 chars)')
@minLength(4)
@maxLength(8)
param nameSuffix string

@description('Days to keep soft-deleted / previous versions of drawings')
param retentionDays int = 30

@description('CanNotDelete lock on the storage account holding the drawings')
param enableStorageDeleteLock bool = true

@description('Provision an Azure Container Registry (set false when deploying prebuilt GHCR images)')
param deployRegistry bool = true

resource rg 'Microsoft.Resources/resourceGroups@2023-07-01' = {
  name: resourceGroupName
  location: location
}

module logAnalytics 'modules/logAnalytics.bicep' = {
  name: 'logAnalytics'
  scope: rg
  params: {
    location: location
    name: 'log-excalidraw-${nameSuffix}'
  }
}

module environment 'modules/containerAppsEnvironment.bicep' = {
  name: 'containerAppsEnvironment'
  scope: rg
  params: {
    location: location
    name: 'cae-excalidraw-${nameSuffix}'
    logAnalyticsCustomerId: logAnalytics.outputs.customerId
    logAnalyticsSharedKey: logAnalytics.outputs.sharedKey
  }
}

module registry 'modules/registry.bicep' = if (deployRegistry) {
  name: 'registry'
  scope: rg
  params: {
    location: location
    name: 'crexcalidraw${nameSuffix}'
  }
}

module storage 'modules/storage.bicep' = {
  name: 'storage'
  scope: rg
  params: {
    location: location
    name: 'stexcalidraw${nameSuffix}'
    retentionDays: retentionDays
    enableDeleteLock: enableStorageDeleteLock
  }
}

module identity 'modules/identity.bicep' = {
  name: 'identity'
  scope: rg
  params: {
    location: location
    name: 'id-excalidraw-${nameSuffix}'
    registryName: deployRegistry ? registry!.outputs.registryName : ''
    storageAccountName: storage.outputs.accountName
    storageContainerName: storage.outputs.containerName
  }
}

output resourceGroupName string = rg.name
output environmentId string = environment.outputs.environmentId
output registryName string = deployRegistry ? registry!.outputs.registryName : ''
output registryLoginServer string = deployRegistry ? registry!.outputs.loginServer : ''
output storageAccountName string = storage.outputs.accountName
output storageBlobEndpoint string = storage.outputs.blobEndpoint
output storageContainerName string = storage.outputs.containerName
output identityId string = identity.outputs.identityId
output identityClientId string = identity.outputs.clientId
output identityPrincipalId string = identity.outputs.principalId
output containerAppName string = 'ca-excalidraw-${nameSuffix}'
