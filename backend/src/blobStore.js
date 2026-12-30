import { Readable } from "node:stream";
import { BlobServiceClient } from "@azure/storage-blob";
import { DefaultAzureCredential, ManagedIdentityCredential } from "@azure/identity";

// Blob layout inside the container (IDs are validated by the API layer):
//   scenes/<id>                         share-link scenes
//   rooms/<roomId>                      collaboration room snapshots
//   files/<id>                          legacy flat image files
//   files/<rooms|shareLinks>/<pid>/<id> prefixed image files
//   users/<userId>/drawings/<id>        per-user saved drawings (plain JSON,
//                                       name kept in blob metadata)
//   users/<userId>/workspaces.json      per-user workspaces + drawing ->
//                                       workspace assignments (workspaces.js)
//
// Store interface:
//   init({createContainer}) / ping()
//   openRead(name) -> { length, stream, etag, metadata, lastModified } | null
//   exists(name) -> boolean
//   getProperties(name) -> { etag, size, metadata, lastModified } | null
//   put(name, buffer, {ifNotExists, ifMatch, contentType, metadata})
//     -> etag (string) | false when ifNotExists and the blob already existed;
//        throws PreconditionFailedError when ifMatch does not match
//   setMetadata(name, metadata, {ifMatch}) -> etag | null (missing)
//   delete(name) -> boolean (false = did not exist)
//   list(prefix) -> [{ name, size, etag, metadata, lastModified }]

export class PreconditionFailedError extends Error {
  constructor() {
    super("precondition failed");
    this.name = "PreconditionFailedError";
  }
}

export function createAzureBlobStore({ accountUrl, connectionString, containerName, clientId }) {
  let service;
  if (connectionString) {
    service = BlobServiceClient.fromConnectionString(connectionString);
  } else {
    if (!accountUrl) throw new Error("AZURE_STORAGE_ACCOUNT_URL or AZURE_STORAGE_CONNECTION_STRING is required");
    // In ACA a user-assigned identity is used (AZURE_CLIENT_ID); locally fall
    // back to the developer's az login etc.
    const credential = clientId
      ? new ManagedIdentityCredential({ clientId })
      : new DefaultAzureCredential();
    service = new BlobServiceClient(accountUrl, credential);
  }
  const container = service.getContainerClient(containerName);

  return {
    kind: connectionString ? "azure-connection-string" : "azure-identity",

    async init({ createContainer = false } = {}) {
      if (createContainer) {
        await container.createIfNotExists();
      }
      await container.getProperties();
    },

    /** Cheap data-plane check that identity, RBAC and network all work. */
    async ping() {
      await container.getProperties();
    },

    async openRead(name) {
      try {
        const res = await container.getBlockBlobClient(name).download();
        return {
          length: res.contentLength,
          stream: res.readableStreamBody,
          etag: res.etag,
          metadata: res.metadata ?? {},
          lastModified: res.lastModified,
        };
      } catch (err) {
        if (err.statusCode === 404) return null;
        throw err;
      }
    },

    async exists(name) {
      return container.getBlockBlobClient(name).exists();
    },

    async getProperties(name) {
      try {
        const p = await container.getBlockBlobClient(name).getProperties();
        return { etag: p.etag, size: p.contentLength, metadata: p.metadata ?? {}, lastModified: p.lastModified };
      } catch (err) {
        if (err.statusCode === 404) return null;
        throw err;
      }
    },

    async put(name, data, { ifNotExists = false, ifMatch, contentType = "application/octet-stream", metadata } = {}) {
      try {
        const res = await container.getBlockBlobClient(name).uploadData(data, {
          blobHTTPHeaders: { blobContentType: contentType },
          metadata,
          conditions: ifNotExists ? { ifNoneMatch: "*" } : ifMatch ? { ifMatch } : undefined,
        });
        return res.etag;
      } catch (err) {
        if (ifNotExists && (err.statusCode === 409 || err.statusCode === 412)) return false;
        if (ifMatch && (err.statusCode === 412 || err.statusCode === 404)) throw new PreconditionFailedError();
        throw err;
      }
    },

    async setMetadata(name, metadata, { ifMatch } = {}) {
      try {
        const res = await container
          .getBlockBlobClient(name)
          .setMetadata(metadata, ifMatch ? { conditions: { ifMatch } } : undefined);
        return res.etag;
      } catch (err) {
        if (err.statusCode === 404) return null;
        if (ifMatch && err.statusCode === 412) throw new PreconditionFailedError();
        throw err;
      }
    },

    async delete(name) {
      const res = await container.getBlockBlobClient(name).deleteIfExists();
      return res.succeeded;
    },

    async list(prefix) {
      const out = [];
      for await (const b of container.listBlobsFlat({ prefix, includeMetadata: true })) {
        out.push({
          name: b.name,
          size: b.properties.contentLength,
          etag: b.properties.etag,
          metadata: b.metadata ?? {},
          lastModified: b.properties.lastModified,
        });
      }
      return out;
    },
  };
}

/** Non-persistent store for local development and tests. */
export function createMemoryStore() {
  const blobs = new Map(); // name -> { data, etag, metadata, lastModified }
  let seq = 0;
  const entry = (data, metadata = {}) => ({
    data: Buffer.from(data),
    etag: `"0x${(++seq).toString(16).toUpperCase()}"`,
    metadata: { ...metadata },
    lastModified: new Date(),
  });
  return {
    kind: "memory",
    async init() {},
    async ping() {},
    async openRead(name) {
      const b = blobs.get(name);
      if (!b) return null;
      return {
        length: b.data.length,
        stream: Readable.from([Buffer.from(b.data)]),
        etag: b.etag,
        metadata: { ...b.metadata },
        lastModified: b.lastModified,
      };
    },
    async exists(name) {
      return blobs.has(name);
    },
    async getProperties(name) {
      const b = blobs.get(name);
      if (!b) return null;
      return { etag: b.etag, size: b.data.length, metadata: { ...b.metadata }, lastModified: b.lastModified };
    },
    async put(name, data, { ifNotExists = false, ifMatch, metadata } = {}) {
      if (ifNotExists && blobs.has(name)) return false;
      if (ifMatch && (!blobs.has(name) || (ifMatch !== "*" && blobs.get(name).etag !== ifMatch))) {
        throw new PreconditionFailedError();
      }
      const b = entry(data, metadata);
      blobs.set(name, b);
      return b.etag;
    },
    async setMetadata(name, metadata, { ifMatch } = {}) {
      const b = blobs.get(name);
      if (!b) return null;
      if (ifMatch && ifMatch !== "*" && b.etag !== ifMatch) throw new PreconditionFailedError();
      const next = entry(b.data, metadata);
      blobs.set(name, next);
      return next.etag;
    },
    async delete(name) {
      return blobs.delete(name);
    },
    async list(prefix) {
      return [...blobs.entries()]
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, b]) => ({
          name,
          size: b.data.length,
          etag: b.etag,
          metadata: { ...b.metadata },
          lastModified: b.lastModified,
        }));
    },
  };
}

/** Reads a whole stream into a Buffer (tests / small payloads only). */
export async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
