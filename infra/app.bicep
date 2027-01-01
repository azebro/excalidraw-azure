// Stage 2 (resource-group scope): the Container App.
//
// One app, two containers sharing localhost and one public hostname:
//   web     :8080  nginx - Excalidraw SPA + routes /api/v2 and /socket.io
//   backend :3002  Node  - collab relay (Socket.IO) + storage API -> Blob
// Built-in auth (Easy Auth, Entra ID) fronts every path, so a single session
// cookie covers the SPA, the websocket and the storage API.
param location string = resourceGroup().location
param containerAppName string
param environmentId string
param registryLoginServer string = ''
param identityId string
param identityClientId string
param storageBlobEndpoint string
param storageContainerName string
param webImage string
param backendImage string
param entraTenantId string
param entraClientId string
// Use Managed Identity as a Federated Identity Credential (MI-as-FIC) for
// Easy Auth instead of a rotating Entra client secret.
param useFederatedIdentityCredential bool = true
// Required only when useFederatedIdentityCredential is false. Guarded in
// 2-deploy-infra.ps1 before deploying; kept @secure() and NOT stored in a
// Bicep var to avoid ARM/Bicep linter warnings.
@secure()
param entraClientSecret string = ''
// Custom domain to keep bound across redeploys (ingress.customDomains is
// replaced on every deployment, so leaving it out would unbind it).
// 2-deploy-infra.ps1 resolves both values from the live app and the
// environment's managed certificates; 3-configure-custom-domain.ps1 does the
// first binding. Empty name = no custom domain yet; name without a
// certificate = hostname added while its certificate is still being issued.
param customDomainName string = ''
param customDomainCertificateId string = ''

var customDomains = empty(customDomainName)
  ? []
  : [
      empty(customDomainCertificateId)
        ? {
            name: customDomainName
            bindingType: 'Disabled'
          }
        : {
            name: customDomainName
            certificateId: customDomainCertificateId
            bindingType: 'SniEnabled'
          }
    ]

// ACA Easy Auth selects MI-as-FIC when clientSecretSettingName points to the
// lowercase sentinel secret 'override-use-mi-fic-assertion-client-id' holding
// the user-assigned managed identity's clientId (NOT the Entra app clientId).
var authSecretName = useFederatedIdentityCredential
  ? 'override-use-mi-fic-assertion-client-id'
  : 'entra-client-secret'

resource containerApp 'Microsoft.App/containerApps@2025-07-01' = {
  name: containerAppName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    managedEnvironmentId: environmentId
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        transport: 'auto'
        allowInsecure: false
        customDomains: customDomains
      }
      registries: empty(registryLoginServer)
        ? []
        : [
            {
              server: registryLoginServer
              identity: identityId
            }
          ]
      secrets: [
        {
          name: authSecretName
          // In FIC mode, ACA requires the non-secret UAMI clientId inside this
          // sentinel secret; in legacy mode, entraClientSecret is @secure().
          #disable-next-line use-secure-value-for-secure-inputs
          value: useFederatedIdentityCredential ? identityClientId : entraClientSecret
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'web'
          image: webImage
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          probes: [
            {
              type: 'Liveness'
              httpGet: {
                port: 8080
                path: '/'
              }
              periodSeconds: 30
            }
          ]
        }
        {
          name: 'backend'
          image: backendImage
          // 1 GiB: request bodies are buffered (bounded by UPLOAD_BUDGET_BYTES).
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            { name: 'PORT', value: '3002' }
            { name: 'AZURE_STORAGE_ACCOUNT_URL', value: storageBlobEndpoint }
            { name: 'AZURE_STORAGE_CONTAINER', value: storageContainerName }
            { name: 'AZURE_CLIENT_ID', value: identityClientId }
            { name: 'UPLOAD_BUDGET_BYTES', value: '134217728' } // 128 MiB buffered at once (~2x in RAM)
          ]
          probes: [
            // The server only listens once Blob access works (retrying with
            // backoff), and /api/v2/health re-checks Blob access - so a
            // replica is only Ready if storage is reachable with the managed
            // identity. If startup exceeds ~30s (e.g. RBAC still propagating
            // after a fresh deploy) ACA restarts the container, which retries.
            {
              type: 'Startup'
              httpGet: {
                port: 3002
                path: '/api/v2/health'
              }
              initialDelaySeconds: 1
              periodSeconds: 3
              failureThreshold: 10
              timeoutSeconds: 3
            }
            {
              type: 'Readiness'
              httpGet: {
                port: 3002
                path: '/api/v2/health'
              }
              periodSeconds: 60
              failureThreshold: 3
              timeoutSeconds: 5
            }
            {
              type: 'Liveness'
              httpGet: {
                port: 3002
                path: '/healthz'
              }
              periodSeconds: 30
              failureThreshold: 3
            }
          ]
        }
      ]
      // maxReplicas MUST stay 1: Socket.IO room membership lives in process
      // memory, so a second replica would silently split collaborators.
      scale: {
        minReplicas: 0
        maxReplicas: 1
        rules: [
          {
            name: 'http-scale'
            http: {
              metadata: {
                concurrentRequests: '50'
              }
            }
          }
        ]
      }
    }
  }
}

resource authConfig 'Microsoft.App/containerApps/authConfigs@2025-07-01' = {
  parent: containerApp
  name: 'current'
  properties: {
    platform: {
      enabled: true
    }
    globalValidation: {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
    }
    // Share/collab links carry the id + decryption key in the URL fragment
    // (#json=... / #room=...); keep it across the login redirect.
    login: {
      preserveUrlFragmentsForLogins: true
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: entraClientId
          clientSecretSettingName: authSecretName
          openIdIssuer: '${environment().authentication.loginEndpoint}${entraTenantId}/v2.0'
        }
      }
    }
  }
}

output defaultFqdn string = containerApp.properties.configuration.ingress.fqdn
output customDomainVerificationId string = containerApp.properties.customDomainVerificationId
output latestRevisionName string = containerApp.properties.latestRevisionName
