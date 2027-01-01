// Client for the self-hosted "My drawings" API (backend/src/api.js,
// /api/v2/me/drawings and /api/v2/me/workspaces). Drawings are stored per
// Entra user; the request is authenticated by the Easy Auth session cookie
// (same origin).

const API = "/api/v2/me";
const ACTIVE_KEY = "excalidraw-azure-active-drawing";
const PENDING_KEEPALIVE_KEY = "excalidraw-azure-pending-keepalive";
// Bumped after workspace changes so other tabs reload the workspace names.
const WORKSPACES_REV_KEY = "excalidraw-azure-workspaces-rev";

/** Max drawings per bulk-move request (backend MAX_BULK_MOVE). */
const MOVE_BATCH = 50;

/** Matches backend defaults for client-side import validation. */
export const MAX_DRAWING_BYTES = 32 * 1024 * 1024;
export const THUMBNAIL_MAX_BYTES = 256 * 1024;
export const MAX_WORKSPACES = 50;
export const MAX_DRAWING_NAME_LENGTH = 120;

/** Easy Auth logout endpoint. */
export const LOGOUT_URL = "/.auth/logout?post_logout_redirect_uri=/";

/**
 * Max UTF-8 payload size sent with Fetch `keepalive: true` on tab hide/unload.
 * Safely below the 64 KiB Fetch spec ceiling (leaving headroom for headers).
 */
export const KEEPALIVE_MAX_BYTES = 56 * 1024;

export type CloudUser = {
  id: string;
  name: string;
};

/**
 * Marker persisted synchronously before firing a `keepalive: true` PUT so a
 * subsequent reload can safely adopt the new server ETag instead of showing a
 * false 412 conflict against the user's own unload save.
 */
export type PendingKeepaliveSave = {
  id: string;
  baseEtag: string;
  signature: string;
  byteLength: number;
  hash: string;
};

export type CloudDrawingInfo = {
  id: string;
  name: string;
  updatedAt: string;
  size: number;
  etag: string;
  /** null = the virtual "Personal" group. Only list/create return it. */
  workspaceId?: string | null;
};

export type DrawingThumbnailInfo = {
  id: string;
  contentType: string;
  size: number;
  etag: string;
  updatedAt: string;
};

export type ThumbnailFetchResult =
  | { status: 200; blob: Blob; etag: string }
  | { status: 304; etag: string }
  | { status: 404 };

export type DrawingVersionInfo = {
  versionId: string;
  isCurrentVersion: boolean;
  updatedAt: string;
  size: number;
  name: string;
};

export type TrashedDrawingInfo = {
  id: string;
  name: string;
  updatedAt: string;
  /** null when demoted by versioned delete before Azure sets deletedOn. */
  deletedAt: string | null;
  size: number;
};

export type Workspace = {
  id: string;
  name: string;
  createdAt: string;
  /** "delete" while deleting it with its drawings hasn't finished. */
  deleteMode: "delete" | null;
};

export type MoveResult = {
  moved: string[];
  failed: { id: string; error: string }[];
};

/** The cloud drawing the current canvas is linked to (autosaved). */
export type ActiveCloudDrawing = {
  id: string;
  name: string;
  etag: string;
  /** Scene signature that was last saved (detects unsaved changes on reload). */
  savedSignature: string | null;
  workspaceId: string | null;
};

export class CloudDrawingsError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "CloudDrawingsError";
  }

  get isConflict() {
    return this.status === 412;
  }

  get isNotFound() {
    return this.status === 404;
  }

  /** Easy Auth session expired (redirected to sign-in). */
  get isSignedOut() {
    return this.status === 401;
  }
}

const isAbortError = (err: unknown, signal?: AbortSignal | null) =>
  Boolean(signal?.aborted) ||
  (err instanceof Error && err.name === "AbortError");

const request = async (
  path: string,
  init: RequestInit = {},
): Promise<Response> => {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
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
      ? new CloudDrawingsError("Could not reach the server.", 0)
      : new CloudDrawingsError("You are offline.", -1);
  }
  // Easy Auth answers an expired session with a redirect to Entra sign-in.
  if (res.type === "opaqueredirect" || res.status === 401) {
    throw new CloudDrawingsError(
      "Your sign-in has expired. Reload the page to sign in again.",
      401,
    );
  }
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      message = (await res.json()).error || message;
    } catch {}
    if (res.status === 413) {
      message = "The drawing is too large to save (try smaller images).";
    } else if (res.status === 412) {
      message = "The drawing was changed in another tab or browser.";
    } else if (res.status === 404 && message === "Not Found") {
      message = "The drawing no longer exists.";
    }
    throw new CloudDrawingsError(message, res.status);
  }
  return res;
};

const withName = (name?: string) =>
  name === undefined ? "" : `?name=${encodeURIComponent(name)}`;

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const getCurrentUser = async (): Promise<CloudUser> => {
  const res = await request("");
  const data = await res.json();
  if (typeof data?.id !== "string" || !data.id.trim()) {
    throw new CloudDrawingsError("Invalid user profile response.", 500);
  }
  return {
    id: data.id.trim(),
    name: typeof data?.name === "string" ? data.name.trim() : "",
  };
};

export const listCloudDrawings = async (): Promise<CloudDrawingInfo[]> => {
  const res = await request("/drawings");
  return (await res.json()).drawings;
};

export const getCloudDrawing = async (
  id: string,
): Promise<{ blob: Blob; name: string; etag: string }> => {
  const res = await request(`/drawings/${encodeURIComponent(id)}`);
  const header = res.headers.get("X-Drawing-Name");
  let name = "Untitled drawing";
  try {
    name = header ? decodeURIComponent(header) : name;
  } catch {}
  const text = await res.text();
  return {
    blob: new Blob([text], { type: "application/json" }),
    name,
    etag: res.headers.get("ETag") || "",
  };
};

export const createCloudDrawing = async (
  name: string,
  sceneJSON: string,
  workspaceId: string | null = null,
): Promise<CloudDrawingInfo> => {
  const inWorkspace = workspaceId
    ? `&workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  const res = await request(`/drawings${withName(name)}${inWorkspace}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: sceneJSON,
  });
  return res.json();
};

/**
 * Normalizes strong/weak quoted ETags (e.g. `W/"0x..."` or `"0x..."` -> `0x...`)
 * so list responses and HTTP ETag headers compare consistently.
 */
export const normalizeEtag = (etag: string): string =>
  etag.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");

/**
 * Fast synchronous 64-bit hex digest (dual 32-bit mixing: FNV-1a + Murmur
 * constant) over UTF-8 bytes, used only to confirm that a server blob matches
 * the exact payload sent via a `keepalive` PUT before unload (not a
 * cryptographic check).
 */
const hashBytes = (bytes: Uint8Array): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
};

export const hashScenePayload = (
  sceneJSON: string,
): { byteLength: number; hash: string } => {
  const bytes = new TextEncoder().encode(sceneJSON);
  return { byteLength: bytes.byteLength, hash: hashBytes(bytes) };
};

/**
 * Encodes `sceneJSON` once to UTF-8 and returns `{ byteLength, hash }` if it
 * fits under `KEEPALIVE_MAX_BYTES`, or `null` otherwise. Short-circuits on
 * UTF-16 `.length` so multi-megabyte scenes never allocate a `Uint8Array`.
 */
export const prepareKeepalivePayload = (
  sceneJSON: string,
): { byteLength: number; hash: string } | null => {
  if (sceneJSON.length > KEEPALIVE_MAX_BYTES) {
    return null;
  }
  const bytes = new TextEncoder().encode(sceneJSON);
  if (bytes.byteLength > KEEPALIVE_MAX_BYTES) {
    return null;
  }
  return { byteLength: bytes.byteLength, hash: hashBytes(bytes) };
};

/** etag "*" overwrites whatever is stored (used to resolve conflicts). */
export const updateCloudDrawing = async (
  id: string,
  sceneJSON: string,
  etag: string,
  opts?: {
    name?: string;
    keepalive?: boolean;
    keepalivePayload?: { byteLength: number; hash: string };
  },
): Promise<CloudDrawingInfo> => {
  const payload =
    opts?.keepalivePayload ??
    (opts?.keepalive ? prepareKeepalivePayload(sceneJSON) : null);
  const useKeepalive = Boolean(opts?.keepalive && payload);
  const path = `/drawings/${encodeURIComponent(id)}${withName(opts?.name)}`;
  const baseInit: RequestInit = {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": etag },
    body: sceneJSON,
  };
  let res: Response;
  try {
    res = await request(
      path,
      useKeepalive ? { ...baseInit, keepalive: true } : baseInit,
    );
  } catch (error) {
    // The Fetch 64 KiB keepalive quota is shared across all in-flight
    // keepalive requests. If a keepalive PUT fails while the page is still
    // visible and online, retry once normally. Because `If-Match` is NOT
    // idempotent after a dropped response (E1 -> E2), verify a 412 against
    // the exact payload hash before treating it as a conflict.
    const canRetryNormally =
      useKeepalive &&
      payload !== null &&
      error instanceof CloudDrawingsError &&
      error.status === 0 &&
      typeof document !== "undefined" &&
      !document.hidden &&
      navigator.onLine;
    if (!canRetryNormally) {
      throw error;
    }
    try {
      res = await request(path, baseInit);
    } catch (retryError) {
      if (retryError instanceof CloudDrawingsError && retryError.isConflict) {
        const fetched = await getCloudDrawing(id).catch(() => null);
        if (fetched) {
          const text = await fetched.blob.text();
          const actual = hashScenePayload(text);
          if (
            actual.byteLength === payload.byteLength &&
            actual.hash === payload.hash
          ) {
            return {
              id,
              name: fetched.name,
              updatedAt: new Date().toISOString(),
              size: actual.byteLength,
              etag: fetched.etag,
            };
          }
        }
      }
      throw retryError;
    }
  }
  return res.json();
};

export const renameCloudDrawing = async (
  id: string,
  name: string,
  etag: string,
): Promise<CloudDrawingInfo> => {
  const res = await request(`/drawings/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "If-Match": etag },
    body: JSON.stringify({ name }),
  });
  return res.json();
};

export const duplicateCloudDrawing = async (
  id: string,
): Promise<CloudDrawingInfo> => {
  const res = await request(`/drawings/${encodeURIComponent(id)}/duplicate`, {
    method: "POST",
  });
  return res.json();
};

export const deleteCloudDrawing = async (id: string): Promise<void> => {
  await request(`/drawings/${encodeURIComponent(id)}`, { method: "DELETE" });
};

export const uploadDrawingThumbnail = async (
  id: string,
  blob: Blob,
  signal?: AbortSignal,
): Promise<DrawingThumbnailInfo> => {
  const res = await request(`/drawings/${encodeURIComponent(id)}/thumbnail`, {
    method: "PUT",
    headers: { "Content-Type": blob.type || "application/octet-stream" },
    body: blob,
    signal,
  });
  return res.json();
};

export const fetchDrawingThumbnail = async (
  id: string,
  opts?: { ifNoneMatch?: string; signal?: AbortSignal },
): Promise<ThumbnailFetchResult> => {
  let res: Response;
  try {
    res = await fetch(`${API}/drawings/${encodeURIComponent(id)}/thumbnail`, {
      credentials: "same-origin",
      // Use "no-store" with a manual If-None-Match so browsers always deliver
      // deterministic 304 responses to JS instead of synthesizing 200 from the
      // HTTP cache. When omitted, "no-cache" still revalidates with the server.
      cache: opts?.ifNoneMatch ? "no-store" : "no-cache",
      redirect: "manual",
      headers: opts?.ifNoneMatch
        ? { "If-None-Match": opts.ifNoneMatch }
        : undefined,
      signal: opts?.signal,
    });
  } catch (err) {
    if (isAbortError(err, opts?.signal)) {
      throw err;
    }
    throw navigator.onLine
      ? new CloudDrawingsError("Could not reach the server.", 0)
      : new CloudDrawingsError("You are offline.", -1);
  }
  if (res.type === "opaqueredirect" || res.status === 401) {
    throw new CloudDrawingsError(
      "Your sign-in has expired. Reload the page to sign in again.",
      401,
    );
  }
  if (res.status === 404) {
    return { status: 404 };
  }
  if (res.status === 304) {
    return {
      status: 304,
      etag: res.headers.get("ETag") || opts?.ifNoneMatch || "",
    };
  }
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      message = (await res.json()).error || message;
    } catch {}
    throw new CloudDrawingsError(message, res.status);
  }
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch (err) {
    if (isAbortError(err, opts?.signal)) {
      throw err;
    }
    throw navigator.onLine
      ? new CloudDrawingsError("Could not read thumbnail.", 0)
      : new CloudDrawingsError("You are offline.", -1);
  }
  return {
    status: 200,
    blob,
    etag: res.headers.get("ETag") || "",
  };
};

export const listDrawingVersions = async (
  id: string,
  signal?: AbortSignal,
): Promise<DrawingVersionInfo[]> => {
  const res = await request(`/drawings/${encodeURIComponent(id)}/versions`, {
    signal,
  });
  return (await res.json()).versions;
};

export const getDrawingVersion = async (
  id: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<{ text: string; name: string; updatedAt: string; etag: string }> => {
  const res = await request(
    `/drawings/${encodeURIComponent(id)}/versions/${encodeURIComponent(
      versionId,
    )}`,
    { signal },
  );
  const header = res.headers.get("X-Drawing-Name");
  let name = "Untitled drawing";
  try {
    name = header ? decodeURIComponent(header) : name;
  } catch {}
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw navigator.onLine
      ? new CloudDrawingsError("Could not read version content.", 0)
      : new CloudDrawingsError("You are offline.", -1);
  }
  return {
    text,
    name,
    updatedAt: res.headers.get("X-Drawing-Updated-At") || "",
    etag: res.headers.get("ETag") || "",
  };
};

export const restoreDrawingVersion = async (
  id: string,
  versionId: string,
  etag?: string,
): Promise<CloudDrawingInfo> => {
  const res = await request(
    `/drawings/${encodeURIComponent(id)}/versions/${encodeURIComponent(
      versionId,
    )}/restore`,
    {
      method: "POST",
      headers: etag ? { "If-Match": etag } : undefined,
    },
  );
  return res.json();
};

export const listTrashedDrawings = async (
  signal?: AbortSignal,
): Promise<TrashedDrawingInfo[]> => {
  const res = await request("/trash", { signal });
  return (await res.json()).drawings;
};

export const restoreTrashedDrawing = async (
  id: string,
): Promise<CloudDrawingInfo> => {
  const res = await request(`/trash/${encodeURIComponent(id)}/restore`, {
    method: "POST",
  });
  return res.json();
};

/** A move leaves the drawing's content, name and ETag unchanged. */
export const moveCloudDrawing = async (
  id: string,
  workspaceId: string | null,
): Promise<void> => {
  await request(
    `/drawings/${encodeURIComponent(id)}/workspace`,
    jsonInit("PUT", { workspaceId }),
  );
};

/** Bulk move; drawings that fail are reported, the rest stay moved. */
export const moveCloudDrawings = async (
  ids: string[],
  workspaceId: string | null,
): Promise<MoveResult> => {
  const result: MoveResult = { moved: [], failed: [] };
  for (let i = 0; i < ids.length; i += MOVE_BATCH) {
    const batch = ids.slice(i, i + MOVE_BATCH);
    try {
      const res = await request(
        "/drawing-moves",
        jsonInit("POST", { ids: batch, workspaceId }),
      );
      const data: MoveResult = await res.json();
      result.moved.push(...data.moved);
      result.failed.push(...data.failed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failed.push(...batch.map((id) => ({ id, error: message })));
    }
  }
  return result;
};

// --- workspaces ---------------------------------------------------------------

export const WORKSPACES_REVISION_STORAGE_KEY = WORKSPACES_REV_KEY;

const notifyWorkspacesChanged = () => {
  try {
    localStorage.setItem(WORKSPACES_REV_KEY, `${Date.now()}-${Math.random()}`);
  } catch {}
};

export const listWorkspaces = async (): Promise<Workspace[]> => {
  const res = await request("/workspaces");
  return (await res.json()).workspaces;
};

export const createWorkspace = async (name: string): Promise<Workspace> => {
  const res = await request("/workspaces", jsonInit("POST", { name }));
  notifyWorkspacesChanged();
  return res.json();
};

export const renameWorkspace = async (
  id: string,
  name: string,
): Promise<Workspace> => {
  const res = await request(
    `/workspaces/${encodeURIComponent(id)}`,
    jsonInit("PATCH", { name }),
  );
  notifyWorkspacesChanged();
  return res.json();
};

/**
 * mode is required for a workspace that still has drawings: "unassign"
 * moves them to Personal, "delete" deletes them too. Already deleted (404)
 * counts as done, so a retry after a lost response succeeds.
 */
export const deleteWorkspace = async (
  id: string,
  mode?: "delete" | "unassign",
): Promise<void> => {
  try {
    await request(
      `/workspaces/${encodeURIComponent(id)}${mode ? `?drawings=${mode}` : ""}`,
      { method: "DELETE" },
    );
  } catch (error) {
    if (!(error instanceof CloudDrawingsError && error.isNotFound)) {
      throw error;
    }
  } finally {
    notifyWorkspacesChanged();
  }
};

// --- active drawing ---------------------------------------------------------
// Persisted so a reload stays linked, and shared with other tabs (which see
// the same local scene). Tabs don't save with each other's ETag; see
// CloudDrawings.tsx.

export const ACTIVE_CLOUD_DRAWING_STORAGE_KEY = ACTIVE_KEY;

export const loadActiveCloudDrawing = (): ActiveCloudDrawing | null => {
  try {
    const raw = localStorage.getItem(ACTIVE_KEY);
    const data = raw ? JSON.parse(raw) : null;
    if (typeof data?.id !== "string" || typeof data?.etag !== "string") {
      return null;
    }
    return {
      id: data.id,
      name: typeof data.name === "string" ? data.name : "Untitled drawing",
      etag: data.etag,
      savedSignature:
        typeof data.savedSignature === "string" ? data.savedSignature : null,
      workspaceId:
        typeof data.workspaceId === "string" ? data.workspaceId : null,
    };
  } catch {
    return null;
  }
};

export const saveActiveCloudDrawing = (active: ActiveCloudDrawing | null) => {
  try {
    if (active) {
      localStorage.setItem(ACTIVE_KEY, JSON.stringify(active));
    } else {
      localStorage.removeItem(ACTIVE_KEY);
    }
  } catch {}
};

// --- pending keepalive save marker ------------------------------------------

export const PENDING_KEEPALIVE_STORAGE_KEY = PENDING_KEEPALIVE_KEY;

export const loadPendingKeepalive = (): PendingKeepaliveSave | null => {
  try {
    const raw = localStorage.getItem(PENDING_KEEPALIVE_KEY);
    const data = raw ? JSON.parse(raw) : null;
    if (
      typeof data?.id !== "string" ||
      typeof data?.baseEtag !== "string" ||
      typeof data?.signature !== "string" ||
      !Number.isSafeInteger(data?.byteLength) ||
      data.byteLength < 0 ||
      typeof data?.hash !== "string"
    ) {
      return null;
    }
    return {
      id: data.id,
      baseEtag: data.baseEtag,
      signature: data.signature,
      byteLength: data.byteLength,
      hash: data.hash,
    };
  } catch {
    return null;
  }
};

export const savePendingKeepalive = (pending: PendingKeepaliveSave | null) => {
  try {
    if (pending) {
      localStorage.setItem(PENDING_KEEPALIVE_KEY, JSON.stringify(pending));
    } else {
      localStorage.removeItem(PENDING_KEEPALIVE_KEY);
    }
  } catch {}
};

/**
 * Clears the pending keepalive marker only when it belongs to `id` (and
 * matches `baseEtag` when provided), avoiding wiping an unrelated tab's
 * unreconciled unload marker.
 */
export const clearPendingKeepaliveIf = (id: string, baseEtag?: string) => {
  const existing = loadPendingKeepalive();
  if (!existing || existing.id !== id) {
    return;
  }
  if (
    baseEtag !== undefined &&
    normalizeEtag(existing.baseEtag) !== normalizeEtag(baseEtag)
  ) {
    return;
  }
  savePendingKeepalive(null);
};
