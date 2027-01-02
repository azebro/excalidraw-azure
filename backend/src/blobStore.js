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
//   users/<userId>/library.json         per-user synced Excalidraw shape library
//   users/<userId>/preferences.json     per-user synced editor preferences (max 8 KiB)
//   users/<userId>/thumbnails/<id>      optional PNG/WebP raster thumbnail
//                                       (max 256 KiB)
//
// Store interface:
//   init({createContainer}) / ping()
//   openRead(name) -> { length, stream, etag, contentType, metadata, lastModified } | null
//   exists(name) -> boolean
//   getProperties(name) -> { etag, size, contentType, metadata, lastModified } | null
//   put(name, buffer, {ifNotExists, ifMatch, contentType, metadata})
//     -> etag (string) | false when ifNotExists and the blob already existed;
//        throws PreconditionFailedError when ifMatch does not match
//   setMetadata(name, metadata, {ifMatch}) -> etag | null (missing)
//   delete(name) -> boolean (false = did not exist)
//   list(prefix) -> [{ name, size, etag, metadata, lastModified }]
//   listVersions(name, {limit}) -> { exists, versions: [{ versionId, isCurrentVersion, updatedAt, size, metadata }] }
//   openReadVersion(name, versionId) -> { length, stream, etag, metadata, lastModified, versionId } | null
//   listDeleted(prefix) -> [{ name, versionId, deleted, size, metadata, lastModified, deletedAt }]
//   undelete(name, {readBuffer}) -> { etag, size, metadata, lastModified } | null
//                                   (throws AlreadyExistsError if active)

export class PreconditionFailedError extends Error {
  constructor(message = "Drawing was changed elsewhere") {
    super(message);
    this.name = "PreconditionFailedError";
  }
}

export class AlreadyExistsError extends Error {
  constructor(message = "Drawing already exists") {
    super(message);
    this.name = "AlreadyExistsError";
  }
}

/**
 * Normalizes fractional seconds in an ISO-8601 UTC versionId to 7 zero-padded
 * digits so timestamps with varying fractional lengths compare accurately.
 */
export function normalizeVersionIdKey(versionId) {
  const s = String(versionId ?? "");
  const m = s.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?Z$/);
  if (!m) return s;
  return `${m[1]}.${(m[2] ?? "").padEnd(7, "0")}Z`;
}

export function compareVersionIdsDesc(a, b) {
  const ka = normalizeVersionIdKey(a);
  const kb = normalizeVersionIdKey(b);
  if (ka === kb) return 0;
  return kb > ka ? 1 : -1;
}

const isActiveEntry = (b) => !b.deleted && (b.isCurrentVersion === true || !b.versionId);

function compareVersionsOrderDesc(a, b) {
  const byId = compareVersionIdsDesc(a.versionId, b.versionId);
  if (byId !== 0) return byId;
  if (a.isCurrentVersion !== b.isCurrentVersion) {
    return a.isCurrentVersion ? -1 : 1;
  }
  return 0;
}

function isBetterDeletedCandidate(candidate, existing) {
  if (!existing) return true;
  // Prefer non-deleted versioned entries over soft-deleted ones so restoring
  // skips an unnecessary undelete() call (and works identically on Azurite).
  // Under the lifecycle policy, older versions age into soft-delete first, so
  // non-deleted entries are newer under normal retention schedules.
  if (Boolean(candidate.deleted) !== Boolean(existing.deleted)) {
    return !candidate.deleted;
  }
  const candVid = typeof candidate.versionId === "string" ? candidate.versionId : "";
  const existVid = typeof existing.versionId === "string" ? existing.versionId : "";
  if (candVid && existVid) {
    const byId = compareVersionIdsDesc(existVid, candVid);
    if (byId !== 0) return byId > 0;
  } else if (candVid !== existVid) {
    return Boolean(candVid);
  }
  const candTime = new Date(candidate.properties?.lastModified ?? 0).getTime();
  const existTime = new Date(existing.properties?.lastModified ?? 0).getTime();
  return candTime > existTime;
}

function toDeletedEntry(entry) {
  return {
    name: entry.name,
    versionId: entry.versionId ?? null,
    deleted: Boolean(entry.deleted),
    size: entry.properties?.contentLength ?? 0,
    metadata: entry.metadata ?? {},
    lastModified: entry.properties?.lastModified ?? new Date(0),
    deletedAt: entry.properties?.deletedOn ?? null,
  };
}

function sortDeletedDesc(entries) {
  return entries.sort((a, b) => {
    const ta = new Date(a.deletedAt ?? a.lastModified ?? 0).getTime();
    const tb = new Date(b.deletedAt ?? b.lastModified ?? 0).getTime();
    if (tb !== ta) return tb - ta;
    return a.name.localeCompare(b.name);
  });
}

export function createBlobStoreFromContainer(container, kind = "azure-custom") {
  const store = {
    kind,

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
          contentType: res.contentType ?? "application/octet-stream",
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
        return {
          etag: p.etag,
          size: p.contentLength,
          contentType: p.contentType ?? "application/octet-stream",
          metadata: p.metadata ?? {},
          lastModified: p.lastModified,
        };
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

    async listVersions(name, { limit = 50 } = {}) {
      const cap = Math.max(1, Math.min(Number(limit) || 50, 50));
      let exists = false;
      const versions = [];
      for await (const b of container.listBlobsFlat({
        prefix: name,
        includeVersions: true,
        includeMetadata: true,
      })) {
        if (b.name !== name) continue;
        if (isActiveEntry(b)) exists = true;
        if (b.deleted || typeof b.versionId !== "string" || !b.versionId) continue;
        const entry = {
          versionId: b.versionId,
          isCurrentVersion: Boolean(b.isCurrentVersion),
          updatedAt: new Date(b.properties?.lastModified ?? Date.now()).toISOString(),
          size: b.properties?.contentLength ?? 0,
          metadata: b.metadata ?? {},
        };
        if (versions.length < cap || compareVersionsOrderDesc(entry, versions[versions.length - 1]) < 0) {
          versions.push(entry);
          versions.sort(compareVersionsOrderDesc);
          if (versions.length > cap) versions.length = cap;
        }
      }
      return { exists, versions };
    },

    async openReadVersion(name, versionId) {
      try {
        const res = await container.getBlockBlobClient(name).withVersion(versionId).download();
        return {
          length: res.contentLength,
          stream: res.readableStreamBody,
          etag: res.etag,
          metadata: res.metadata ?? {},
          lastModified: res.lastModified,
          versionId,
        };
      } catch (err) {
        if (err.statusCode === 404) return null;
        throw err;
      }
    },

    async listDeleted(prefix) {
      const activeNames = new Set();
      const bestDeleted = new Map();
      for await (const b of container.listBlobsFlat({
        prefix,
        includeVersions: true,
        includeDeleted: true,
        includeMetadata: true,
      })) {
        if (isActiveEntry(b)) {
          activeNames.add(b.name);
          bestDeleted.delete(b.name);
          continue;
        }
        if (activeNames.has(b.name)) continue;
        if (isBetterDeletedCandidate(b, bestDeleted.get(b.name))) {
          bestDeleted.set(b.name, b);
        }
      }
      return sortDeletedDesc([...bestDeleted.values()].map(toDeletedEntry));
    },

    async undelete(name, { readBuffer, assertAllowed } = {}) {
      let best = null;
      for await (const b of container.listBlobsFlat({
        prefix: name,
        includeVersions: true,
        includeDeleted: true,
        includeMetadata: true,
      })) {
        if (b.name !== name) continue;
        if (isActiveEntry(b)) {
          throw new AlreadyExistsError();
        }
        if (isBetterDeletedCandidate(b, best)) {
          best = b;
        }
      }
      if (!best) return null;

      if (assertAllowed && best.properties?.contentLength !== undefined) {
        assertAllowed(best.properties.contentLength);
      }

      if (best.deleted) {
        await container.getBlockBlobClient(name).undelete();
        if (!best.versionId) {
          const props = await store.getProperties(name);
          if (!props) return null;
          return props;
        }
      }

      const blob = await store.openReadVersion(name, best.versionId);
      if (!blob) return null;
      const body = readBuffer ? await readBuffer(blob) : await streamToBuffer(blob.stream);
      const etag = await store.put(name, body, {
        ifNotExists: true,
        contentType: "application/json",
        metadata: blob.metadata,
      });
      if (!etag) {
        throw new AlreadyExistsError();
      }
      return {
        etag,
        size: body.length,
        metadata: blob.metadata,
        lastModified: new Date(),
      };
    },
  };
  return store;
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
  return createBlobStoreFromContainer(
    container,
    connectionString ? "azure-connection-string" : "azure-identity",
  );
}

/** Non-persistent store for local development and tests (emulates Blob versioning). */
export function createMemoryStore() {
  const records = new Map(); // name -> { versions: [...] }
  let seq = 0;
  let lastTick = 0n;

  // Strictly monotonic RFC3339 timestamp with 7 fractional digits (100ns ticks).
  const nextVersionId = () => {
    const nowTick = BigInt(Date.now()) * 10000n;
    lastTick = nowTick > lastTick ? nowTick : lastTick + 1n;
    const ms = Number(lastTick / 10000n);
    const rem = String(lastTick % 10000n).padStart(4, "0");
    const iso = new Date(ms).toISOString(); // YYYY-MM-DDTHH:mm:ss.mmmZ
    return `${iso.slice(0, -1)}${rem}Z`;
  };

  const makeVersion = (data, metadata = {}, contentType = "application/octet-stream") => ({
    versionId: nextVersionId(),
    data: Buffer.from(data),
    etag: `"0x${(++seq).toString(16).toUpperCase()}"`,
    contentType,
    metadata: { ...metadata },
    lastModified: new Date(),
    isCurrentVersion: true,
    deleted: false,
    deletedAt: null,
  });

  const currentVersion = (name) => {
    const rec = records.get(name);
    if (!rec) return null;
    for (let i = rec.versions.length - 1; i >= 0; i--) {
      const v = rec.versions[i];
      if (!v.deleted && v.isCurrentVersion) return v;
    }
    return null;
  };

  const appendVersion = (name, data, metadata = {}, contentType = "application/octet-stream") => {
    let rec = records.get(name);
    if (!rec) {
      rec = { versions: [] };
      records.set(name, rec);
    }
    for (const v of rec.versions) v.isCurrentVersion = false;
    const next = makeVersion(data, metadata, contentType);
    rec.versions.push(next);
    return next;
  };

  const store = {
    kind: "memory",
    async init() {},
    async ping() {},
    async openRead(name) {
      const b = currentVersion(name);
      if (!b) return null;
      return {
        length: b.data.length,
        stream: Readable.from([Buffer.from(b.data)]),
        etag: b.etag,
        contentType: b.contentType,
        metadata: { ...b.metadata },
        lastModified: b.lastModified,
      };
    },
    async exists(name) {
      return currentVersion(name) !== null;
    },
    async getProperties(name) {
      const b = currentVersion(name);
      if (!b) return null;
      return {
        etag: b.etag,
        size: b.data.length,
        contentType: b.contentType,
        metadata: { ...b.metadata },
        lastModified: b.lastModified,
      };
    },
    async put(name, data, { ifNotExists = false, ifMatch, contentType = "application/octet-stream", metadata } = {}) {
      const current = currentVersion(name);
      if (ifNotExists && current) return false;
      if (ifMatch && (!current || (ifMatch !== "*" && current.etag !== ifMatch))) {
        throw new PreconditionFailedError();
      }
      return appendVersion(name, data, metadata, contentType).etag;
    },
    async setMetadata(name, metadata, { ifMatch } = {}) {
      const current = currentVersion(name);
      if (!current) return null;
      if (ifMatch && ifMatch !== "*" && current.etag !== ifMatch) throw new PreconditionFailedError();
      return appendVersion(name, current.data, metadata, current.contentType).etag;
    },
    async delete(name) {
      const current = currentVersion(name);
      if (!current) return false;
      // Match real Azure Blob Versioning + Azurite: deleting demotes the
      // current version to a previous version with deleted: false / deletedAt: null.
      current.isCurrentVersion = false;
      return true;
    },
    async list(prefix) {
      const out = [];
      for (const name of records.keys()) {
        if (!name.startsWith(prefix)) continue;
        const b = currentVersion(name);
        if (!b) continue;
        out.push({
          name,
          size: b.data.length,
          etag: b.etag,
          metadata: { ...b.metadata },
          lastModified: b.lastModified,
        });
      }
      return out;
    },
    async listVersions(name, { limit = 50 } = {}) {
      const cap = Math.max(1, Math.min(Number(limit) || 50, 50));
      const rec = records.get(name);
      if (!rec) return { exists: false, versions: [] };
      const exists = currentVersion(name) !== null;
      const versions = rec.versions
        .filter((v) => !v.deleted)
        .map((v) => ({
          versionId: v.versionId,
          isCurrentVersion: v.isCurrentVersion,
          updatedAt: v.lastModified.toISOString(),
          size: v.data.length,
          metadata: { ...v.metadata },
        }))
        .sort(compareVersionsOrderDesc)
        .slice(0, cap);
      return { exists, versions };
    },
    async openReadVersion(name, versionId) {
      const rec = records.get(name);
      if (!rec) return null;
      const v = rec.versions.find((entry) => !entry.deleted && entry.versionId === versionId);
      if (!v) return null;
      return {
        length: v.data.length,
        stream: Readable.from([Buffer.from(v.data)]),
        etag: v.etag,
        metadata: { ...v.metadata },
        lastModified: v.lastModified,
        versionId: v.versionId,
      };
    },
    async listDeleted(prefix) {
      const out = [];
      for (const [name, rec] of records.entries()) {
        if (!name.startsWith(prefix) || rec.versions.length === 0) continue;
        if (currentVersion(name) !== null) continue;
        let best = null;
        for (const v of rec.versions) {
          const cand = {
            name,
            versionId: v.versionId,
            deleted: v.deleted,
            metadata: v.metadata,
            properties: {
              contentLength: v.data.length,
              lastModified: v.lastModified,
              deletedOn: v.deletedAt,
            },
          };
          if (isBetterDeletedCandidate(cand, best)) best = cand;
        }
        if (best) out.push(toDeletedEntry(best));
      }
      return sortDeletedDesc(out);
    },
    async undelete(name, { readBuffer, assertAllowed } = {}) {
      if (currentVersion(name) !== null) throw new AlreadyExistsError();
      const rec = records.get(name);
      if (!rec || rec.versions.length === 0) return null;
      let best = null;
      let bestEntry = null;
      for (const v of rec.versions) {
        const cand = {
          name,
          versionId: v.versionId,
          deleted: v.deleted,
          metadata: v.metadata,
          properties: {
            contentLength: v.data.length,
            lastModified: v.lastModified,
            deletedOn: v.deletedAt,
          },
        };
        if (isBetterDeletedCandidate(cand, best)) {
          best = cand;
          bestEntry = v;
        }
      }
      if (!bestEntry) return null;
      if (assertAllowed) {
        assertAllowed(bestEntry.data.length);
      }
      if (bestEntry.deleted) {
        bestEntry.deleted = false;
        bestEntry.deletedAt = null;
      }
      const blob = await store.openReadVersion(name, bestEntry.versionId);
      if (!blob) return null;
      const body = readBuffer ? await readBuffer(blob) : await streamToBuffer(blob.stream);
      const etag = await store.put(name, body, {
        ifNotExists: true,
        contentType: "application/json",
        metadata: blob.metadata,
      });
      if (!etag) throw new AlreadyExistsError();
      return {
        etag,
        size: body.length,
        metadata: blob.metadata,
        lastModified: new Date(),
      };
    },
    /** Test-only helper to simulate Azure soft-deleted entries with deletedOn set. */
    _markSoftDeleted(name, deletedAt = new Date()) {
      const rec = records.get(name);
      if (!rec) return false;
      for (const v of rec.versions) {
        v.isCurrentVersion = false;
        v.deleted = true;
        v.deletedAt = deletedAt;
      }
      return true;
    },
  };
  return store;
}

/** Reads a whole stream into a Buffer (tests / small payloads only). */
export async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
