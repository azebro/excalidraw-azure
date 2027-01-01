// Client + pure merge/delta helpers for the per-user cloud-synced Excalidraw
// shape library (backend/src/api.js, /api/v2/me/library).

import type { LibraryItem, LibraryItems } from "@excalidraw/excalidraw/types";

import { hashScenePayload, normalizeEtag } from "./cloudDrawings";

const API = "/api/v2/me/library";

export const MAX_LIBRARY_BYTES = 10 * 1024 * 1024;
export const LIBRARY_KEEPALIVE_MAX_BYTES = 56 * 1024;
export const LIBRARY_SYNC_META_KEY = "excalidraw-azure-library-sync";
export const LIBRARY_REVISION_STORAGE_KEY = "excalidraw-azure-library-rev";
export const LEGACY_LOCAL_STORAGE_LIBRARY_KEY = "excalidraw-library";

export type LibraryDelta = {
  addedOrUpdatedIds: string[];
  deletedIds: string[];
};

export type PendingLibraryKeepalive = {
  baseEtag: string | null;
  byteLength: number;
  hash: string;
};

export type LibrarySyncMeta = {
  userId: string | null;
  /** True only after at least one successful cloud reconciliation for userId. */
  initialized: boolean;
  etag: string | null;
  dirty: boolean;
  seq: number;
  addedOrUpdatedIds: string[];
  deletedIds: string[];
  pendingKeepalive: PendingLibraryKeepalive | null;
};

export type PutLibraryConcurrency = { etag: string } | { ifNoneMatch: "*" };

export type CloudLibraryResponse = {
  libraryItems: LibraryItems;
  etag: string;
  rawText: string;
};

export type PutLibraryResult = {
  itemCount: number;
  size: number;
  etag: string;
  updatedAt: string;
};

export class CloudLibraryError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "CloudLibraryError";
  }

  get isConflict() {
    return this.status === 412;
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isSignedOut() {
    return this.status === 401;
  }

  get isTooLarge() {
    return this.status === 413;
  }

  get isBadRequest() {
    return this.status === 400;
  }
}

export const emptyLibraryDelta = (): LibraryDelta => ({
  addedOrUpdatedIds: [],
  deletedIds: [],
});

export const defaultLibrarySyncMeta = (
  userId: string | null = null,
): LibrarySyncMeta => ({
  userId,
  initialized: false,
  etag: null,
  dirty: false,
  seq: 0,
  addedOrUpdatedIds: [],
  deletedIds: [],
  pendingKeepalive: null,
});

const isAbortError = (err: unknown, signal?: AbortSignal | null) =>
  Boolean(signal?.aborted) ||
  (err instanceof Error && err.name === "AbortError");

const request = async (init: RequestInit = {}): Promise<Response> => {
  let res: Response;
  try {
    res = await fetch(API, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
      ...init,
    });
  } catch (err) {
    if (isAbortError(err, init.signal)) {
      throw err;
    }
    throw navigator.onLine
      ? new CloudLibraryError("Could not reach the server.", 0)
      : new CloudLibraryError("You are offline.", -1);
  }
  if (res.type === "opaqueredirect" || res.status === 401) {
    throw new CloudLibraryError(
      "Your sign-in has expired. Reload to sync your shape library.",
      401,
    );
  }
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      message = (await res.json()).error || message;
    } catch {}
    if (res.status === 413) {
      message =
        "Your shape library is too large to sync (limit 10 MB). Remove unused items to resume syncing.";
    } else if (res.status === 412) {
      message = "The shape library was changed in another tab or browser.";
    } else if (res.status === 404 && message === "Not Found") {
      message = "Library not found";
    }
    throw new CloudLibraryError(message, res.status);
  }
  return res;
};

export const serializeCloudLibrary = (libraryItems: LibraryItems): string =>
  JSON.stringify({
    type: "excalidrawlib",
    version: 2,
    libraryItems,
  });

export const hashLibraryPayload = (
  libraryJSON: string,
): { byteLength: number; hash: string } => hashScenePayload(libraryJSON);

export const prepareLibraryKeepalivePayload = (
  libraryJSON: string,
): { byteLength: number; hash: string } | null => {
  if (libraryJSON.length > LIBRARY_KEEPALIVE_MAX_BYTES) {
    return null;
  }
  const payload = hashLibraryPayload(libraryJSON);
  if (payload.byteLength > LIBRARY_KEEPALIVE_MAX_BYTES) {
    return null;
  }
  return payload;
};

export const getCloudLibrary = async (
  signal?: AbortSignal,
): Promise<CloudLibraryResponse | null> => {
  let res: Response;
  try {
    res = await request({ signal });
  } catch (err) {
    if (err instanceof CloudLibraryError && err.isNotFound) {
      return null;
    }
    throw err;
  }
  let rawText: string;
  try {
    rawText = await res.text();
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw navigator.onLine
      ? new CloudLibraryError("Could not read cloud shape library.", 0)
      : new CloudLibraryError("You are offline.", -1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CloudLibraryError("Cloud shape library JSON is invalid.", 500);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { libraryItems?: unknown }).libraryItems)
  ) {
    throw new CloudLibraryError("Cloud shape library JSON is invalid.", 500);
  }
  const items = (parsed as { libraryItems: LibraryItems }).libraryItems;
  const etag = res.headers.get("ETag")?.trim() || "";
  if (!etag) {
    throw new CloudLibraryError(
      "Cloud shape library response is missing ETag.",
      500,
    );
  }
  return {
    libraryItems: items,
    etag,
    rawText,
  };
};

export const putCloudLibrary = async (
  libraryItems: LibraryItems,
  concurrency: PutLibraryConcurrency,
  opts?: {
    keepalive?: boolean;
    keepalivePayload?: { byteLength: number; hash: string };
    serialized?: string;
  },
): Promise<PutLibraryResult> => {
  const body = opts?.serialized ?? serializeCloudLibrary(libraryItems);
  const payload =
    opts?.keepalivePayload ??
    (opts?.keepalive ? prepareLibraryKeepalivePayload(body) : null);
  const useKeepalive = Boolean(opts?.keepalive && payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if ("ifNoneMatch" in concurrency) {
    headers["If-None-Match"] = concurrency.ifNoneMatch;
  } else {
    headers["If-Match"] = concurrency.etag;
  }
  const baseInit: RequestInit = { method: "PUT", headers, body };
  let res: Response;
  try {
    res = await request(
      useKeepalive ? { ...baseInit, keepalive: true } : baseInit,
    );
  } catch (error) {
    // Shared 64 KiB Fetch keepalive quota (also used by drawing autosave):
    // if rejected while still visible and online, retry once normally and
    // verify a 412 against the exact payload hash before treating as conflict.
    const canRetryNormally =
      useKeepalive &&
      payload !== null &&
      error instanceof CloudLibraryError &&
      error.status === 0 &&
      typeof document !== "undefined" &&
      !document.hidden &&
      navigator.onLine;
    if (!canRetryNormally) {
      throw error;
    }
    try {
      res = await request(baseInit);
    } catch (retryError) {
      if (retryError instanceof CloudLibraryError && retryError.isConflict) {
        const fetched = await getCloudLibrary().catch(() => null);
        if (fetched) {
          const actual = hashLibraryPayload(fetched.rawText);
          if (
            actual.byteLength === payload.byteLength &&
            actual.hash === payload.hash
          ) {
            return {
              itemCount: fetched.libraryItems.length,
              size: actual.byteLength,
              etag: fetched.etag,
              updatedAt: new Date().toISOString(),
            };
          }
        }
      }
      throw retryError;
    }
  }
  return res.json();
};

// --- Fingerprinting, content-equivalence, delta & merge ---------------------

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`)
    .join(",")}}`;
};

const stripTransientElementFields = (el: Record<string, unknown>) => {
  const { error: _error, ...rest } = el;
  return rest;
};

/**
 * Exact state fingerprint for delta detection and no-op suppression: covers
 * `id`, `name`, `status`, and all stable element properties (excluding
 * transient `error`).
 */
export const libraryItemFingerprint = (item: LibraryItem): string =>
  stableJson({
    id: item.id,
    name: item.name ?? "",
    status: item.status ?? "unpublished",
    elements: (item.elements ?? []).map((el) =>
      stripTransientElementFields(el as unknown as Record<string, unknown>),
    ),
  });

/**
 * Content-equivalence key for `firstSync` deduplication across devices/V1
 * packs: strips volatile identity/version fields and translates element
 * origins relative to the item's minimum `(x, y)`.
 */
export const libraryItemContentKey = (item: LibraryItem): string => {
  const elements = item.elements ?? [];
  if (elements.length === 0) {
    return `empty:${item.name ?? ""}`;
  }
  let minX = Infinity;
  let minY = Infinity;
  for (const el of elements) {
    if (typeof el.x === "number" && el.x < minX) {
      minX = el.x;
    }
    if (typeof el.y === "number" && el.y < minY) {
      minY = el.y;
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
  }
  if (!Number.isFinite(minY)) {
    minY = 0;
  }
  const normalized = elements.map((el) => {
    const {
      id: _id,
      seed: _seed,
      version: _version,
      versionNonce: _nonce,
      updated: _updated,
      groupIds: _groups,
      index: _index,
      error: _error,
      x,
      y,
      ...rest
    } = el as unknown as Record<string, unknown>;
    return {
      ...rest,
      x: typeof x === "number" ? Math.round((x - minX) * 100) / 100 : 0,
      y: typeof y === "number" ? Math.round((y - minY) * 100) / 100 : 0,
    };
  });
  return stableJson({ name: item.name ?? "", elements: normalized });
};

export const areLibrariesSemanticallyEqual = (
  a: LibraryItems,
  b: LibraryItems,
): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (libraryItemFingerprint(a[i]) !== libraryItemFingerprint(b[i])) {
      return false;
    }
  }
  return true;
};

export const isEmptyLibraryDelta = (delta: LibraryDelta): boolean =>
  delta.addedOrUpdatedIds.length === 0 && delta.deletedIds.length === 0;

export const computeLibraryDelta = (
  baseItems: LibraryItems,
  nextItems: LibraryItems,
): LibraryDelta => {
  const baseById = new Map<string, string>();
  for (const item of baseItems) {
    baseById.set(item.id, libraryItemFingerprint(item));
  }
  const nextIds = new Set<string>();
  const addedOrUpdatedIds: string[] = [];
  for (const item of nextItems) {
    nextIds.add(item.id);
    const prevFp = baseById.get(item.id);
    if (prevFp === undefined || prevFp !== libraryItemFingerprint(item)) {
      addedOrUpdatedIds.push(item.id);
    }
  }
  const deletedIds: string[] = [];
  for (const id of baseById.keys()) {
    if (!nextIds.has(id)) {
      deletedIds.push(id);
    }
  }
  return { addedOrUpdatedIds, deletedIds };
};

export const accumulateLibraryDelta = (
  prev: LibraryDelta,
  next: LibraryDelta,
): LibraryDelta => {
  const added = new Set(prev.addedOrUpdatedIds);
  const deleted = new Set(prev.deletedIds);
  for (const id of next.addedOrUpdatedIds) {
    deleted.delete(id);
    added.add(id);
  }
  for (const id of next.deletedIds) {
    added.delete(id);
    deleted.add(id);
  }
  return {
    addedOrUpdatedIds: [...added],
    deletedIds: [...deleted],
  };
};

/**
 * Merges remote cloud items with local browser items:
 * - `firstSync: true`: union of remote + local, deduplicating by `id` AND
 *   content equivalence so local items are never wiped on first cloud sync
 *   (or concurrent `If-None-Match: *` `412` races).
 * - `firstSync: false`: starts from remote, removes `delta.deletedIds`, and
 *   applies `delta.addedOrUpdatedIds` from `localItems` (updating in place
 *   when present in remote, prepending newly added items).
 */
export const mergeCloudAndLocalLibrary = (
  remoteItems: LibraryItems,
  localItems: LibraryItems,
  delta: LibraryDelta,
  opts: { firstSync?: boolean } = {},
): LibraryItems => {
  if (opts.firstSync) {
    const seenIds = new Set<string>();
    const seenContent = new Set<string>();
    for (const item of remoteItems) {
      seenIds.add(item.id);
      seenContent.add(libraryItemContentKey(item));
    }
    const localAdditions: LibraryItem[] = [];
    for (const item of localItems) {
      if (seenIds.has(item.id)) {
        continue;
      }
      const key = libraryItemContentKey(item);
      if (seenContent.has(key)) {
        continue;
      }
      seenIds.add(item.id);
      seenContent.add(key);
      localAdditions.push(item);
    }
    return [...localAdditions, ...remoteItems];
  }

  const deleted = new Set(delta.deletedIds);
  const dirty = new Set(delta.addedOrUpdatedIds);
  const localById = new Map<string, LibraryItem>();
  for (const item of localItems) {
    localById.set(item.id, item);
  }

  const remoteRemainingIds = new Set<string>();
  const updatedRemote: LibraryItem[] = [];
  for (const item of remoteItems) {
    if (deleted.has(item.id)) {
      continue;
    }
    remoteRemainingIds.add(item.id);
    if (dirty.has(item.id) && localById.has(item.id)) {
      updatedRemote.push(localById.get(item.id)!);
    } else {
      updatedRemote.push(item);
    }
  }

  const newlyAdded: LibraryItem[] = [];
  for (const item of localItems) {
    if (
      dirty.has(item.id) &&
      !deleted.has(item.id) &&
      !remoteRemainingIds.has(item.id)
    ) {
      newlyAdded.push(item);
    }
  }

  return [...newlyAdded, ...updatedRemote];
};

export const doesPendingKeepaliveMatch = (
  pending: PendingLibraryKeepalive | null,
  remote: CloudLibraryResponse | null,
): boolean => {
  if (!pending || !remote) {
    return false;
  }
  if (
    pending.baseEtag !== null &&
    normalizeEtag(remote.etag) === normalizeEtag(pending.baseEtag)
  ) {
    return false;
  }
  const actual = hashLibraryPayload(remote.rawText);
  return (
    actual.byteLength === pending.byteLength && actual.hash === pending.hash
  );
};

// --- localStorage sync metadata & cross-tab revision ------------------------

const stringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];

export const loadLibrarySyncMeta = (): LibrarySyncMeta | null => {
  try {
    const raw = localStorage.getItem(LIBRARY_SYNC_META_KEY);
    if (!raw) {
      return null;
    }
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") {
      return null;
    }
    const pk = data.pendingKeepalive;
    const pendingKeepalive: PendingLibraryKeepalive | null =
      pk &&
      typeof pk === "object" &&
      (pk.baseEtag === null || typeof pk.baseEtag === "string") &&
      Number.isSafeInteger(pk.byteLength) &&
      pk.byteLength >= 0 &&
      typeof pk.hash === "string"
        ? { baseEtag: pk.baseEtag, byteLength: pk.byteLength, hash: pk.hash }
        : null;
    return {
      userId: typeof data.userId === "string" ? data.userId : null,
      // Backward compatibility for any existing meta written before `initialized`
      // existed: treat as initialized only if it already had a server etag.
      initialized:
        typeof data.initialized === "boolean"
          ? data.initialized
          : typeof data.etag === "string",
      etag: typeof data.etag === "string" ? data.etag : null,
      dirty: Boolean(data.dirty),
      seq: Number.isSafeInteger(data.seq) && data.seq >= 0 ? data.seq : 0,
      addedOrUpdatedIds: stringArray(data.addedOrUpdatedIds),
      deletedIds: stringArray(data.deletedIds),
      pendingKeepalive,
    };
  } catch {
    return null;
  }
};

export const saveLibrarySyncMeta = (meta: LibrarySyncMeta | null) => {
  try {
    if (meta) {
      localStorage.setItem(LIBRARY_SYNC_META_KEY, JSON.stringify(meta));
    } else {
      localStorage.removeItem(LIBRARY_SYNC_META_KEY);
    }
  } catch {}
};

export const readLibraryRevision = (): string | null => {
  try {
    return localStorage.getItem(LIBRARY_REVISION_STORAGE_KEY);
  } catch {
    return null;
  }
};

export const bumpLibraryRevision = (): string => {
  const rev = `${Date.now()}-${Math.random()}`;
  try {
    localStorage.setItem(LIBRARY_REVISION_STORAGE_KEY, rev);
  } catch {}
  return rev;
};
