// Client for the self-hosted "My drawings" API (backend/src/api.js,
// /api/v2/me/drawings and /api/v2/me/workspaces). Drawings are stored per
// Entra user; the request is authenticated by the Easy Auth session cookie
// (same origin).

const API = "/api/v2/me";
const ACTIVE_KEY = "excalidraw-azure-active-drawing";
// Bumped after workspace changes so other tabs reload the workspace names.
const WORKSPACES_REV_KEY = "excalidraw-azure-workspaces-rev";

/** Max drawings per bulk-move request (backend MAX_BULK_MOVE). */
const MOVE_BATCH = 50;

export type CloudDrawingInfo = {
  id: string;
  name: string;
  updatedAt: string;
  size: number;
  etag: string;
  /** null = the virtual "Personal" group. Only list/create return it. */
  workspaceId?: string | null;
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
  } catch {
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

/** etag "*" overwrites whatever is stored (used to resolve conflicts). */
export const updateCloudDrawing = async (
  id: string,
  sceneJSON: string,
  etag: string,
  name?: string,
): Promise<CloudDrawingInfo> => {
  const res = await request(
    `/drawings/${encodeURIComponent(id)}${withName(name)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: sceneJSON,
    },
  );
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

export const deleteCloudDrawing = async (id: string): Promise<void> => {
  await request(`/drawings/${encodeURIComponent(id)}`, { method: "DELETE" });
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
