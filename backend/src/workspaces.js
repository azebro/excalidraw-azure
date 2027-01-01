import { randomBytes } from "node:crypto";
import { PreconditionFailedError, streamToBuffer } from "./blobStore.js";

// Personal workspaces that group a user's drawings. Everything lives in one
// index blob per user, users/<userId>/workspaces.json:
//
//   { version: 1,
//     workspaces: [{ id, name, createdAt, deleteMode: null | "delete" }],
//     assignments: { <drawingId>: <workspaceId> } }
//
// Assignments are deliberately NOT kept in drawing blob metadata: Set Blob
// Metadata changes the drawing's ETag and Last-Modified, which would make a
// move look like a conflicting edit to every other tab and reorder the list.
// A missing index (or a missing assignment) means the drawing is in the
// virtual "Personal" group, so existing drawings need no migration.
//
// Writes are serialised per user in-process (the backend runs one replica)
// and guarded by ETag compare-and-swap against any other writer.

export const MAX_WORKSPACES = 50;
export const MAX_WORKSPACE_NAME_LENGTH = 120;
export const MAX_BULK_MOVE = 50;
const RESERVED_NAME = "personal";
const CAS_ATTEMPTS = 6;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class HttpError extends Error {
  constructor(status, message, body = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export const isValidId = (id) => typeof id === "string" && ID_RE.test(id);
export const indexBlobName = (userId) => `users/${userId}/workspaces.json`;
const drawingsPrefix = (userId) => `users/${userId}/drawings/`;
const thumbnailBlobName = (userId, drawingId) => `users/${userId}/thumbnails/${drawingId}`;
const nameKey = (name) => name.normalize("NFC").toLowerCase();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizeWorkspaceName(raw) {
  if (typeof raw !== "string") throw new HttpError(400, 'Body must be JSON: {"name": "..."}');
  const name = raw
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name) throw new HttpError(400, "Workspace name is required");
  if (name.length > MAX_WORKSPACE_NAME_LENGTH) {
    throw new HttpError(400, `Workspace name must be at most ${MAX_WORKSPACE_NAME_LENGTH} characters`);
  }
  if (nameKey(name) === RESERVED_NAME) throw new HttpError(400, '"Personal" is reserved');
  return name;
}

function parseIndex(buffer) {
  let raw;
  try {
    raw = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("workspaces index is not valid JSON");
  }
  const workspaces = (Array.isArray(raw?.workspaces) ? raw.workspaces : [])
    .filter((w) => isValidId(w?.id) && typeof w.name === "string")
    .map((w) => ({
      id: w.id,
      name: w.name,
      createdAt: typeof w.createdAt === "string" ? w.createdAt : new Date(0).toISOString(),
      deleteMode: w.deleteMode === "delete" ? "delete" : null,
    }));
  const assignments = {};
  if (raw?.assignments && typeof raw.assignments === "object") {
    for (const [drawingId, workspaceId] of Object.entries(raw.assignments)) {
      if (isValidId(drawingId) && isValidId(workspaceId)) assignments[drawingId] = workspaceId;
    }
  }
  return { version: 1, workspaces, assignments };
}

const publicWorkspace = ({ id, name, createdAt, deleteMode }) => ({ id, name, createdAt, deleteMode });

export function createWorkspaceService(store) {
  const locks = new Map(); // userId -> tail of the write queue

  async function withUserLock(userId, fn) {
    const previous = locks.get(userId) ?? Promise.resolve();
    let release;
    const mine = new Promise((resolve) => (release = resolve));
    const tail = previous.then(() => mine);
    locks.set(userId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(userId) === tail) locks.delete(userId);
    }
  }

  async function readIndex(userId) {
    const blob = await store.openRead(indexBlobName(userId));
    if (!blob) return { index: { version: 1, workspaces: [], assignments: {} }, etag: null };
    return { index: parseIndex(await streamToBuffer(blob.stream)), etag: blob.etag };
  }

  async function listDrawingIds(userId) {
    const prefix = drawingsPrefix(userId);
    return new Set((await store.list(prefix)).map((b) => b.name.slice(prefix.length)));
  }

  /**
   * Runs mutate(index) and writes the index back with If-Match
   * (If-None-Match: * when it doesn't exist yet), retrying on a concurrent
   * write. mutate may be async, may throw HttpError, and is re-run on every
   * attempt. The write is skipped if nothing changed. Callers must hold the
   * user's lock (see updateIndex).
   */
  async function casIndex(userId, mutate) {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { index, etag } = await readIndex(userId);
      const before = JSON.stringify(index);
      const result = await mutate(index);
      const known = new Set(index.workspaces.map((w) => w.id));
      for (const [drawingId, workspaceId] of Object.entries(index.assignments)) {
        if (!known.has(workspaceId)) delete index.assignments[drawingId];
      }
      const after = JSON.stringify(index);
      if (after === before) return result;
      const options = { contentType: "application/json" };
      try {
        const written = await store.put(
          indexBlobName(userId),
          Buffer.from(after),
          etag ? { ...options, ifMatch: etag } : { ...options, ifNotExists: true },
        );
        if (written) return result;
      } catch (err) {
        if (!(err instanceof PreconditionFailedError)) throw err;
      }
      await sleep(10 + Math.random() * 40 * (attempt + 1));
    }
    throw new HttpError(503, "Workspaces are busy, retry shortly", { retryAfter: 2 });
  }

  const updateIndex = (userId, mutate) => withUserLock(userId, () => casIndex(userId, mutate));

  const findWorkspace = (index, id) => index.workspaces.find((w) => w.id === id);

  function requireTarget(index, workspaceId) {
    const ws = findWorkspace(index, workspaceId);
    if (!ws) throw new HttpError(404, "Workspace not found");
    if (ws.deleteMode) throw new HttpError(409, "The workspace is being deleted");
    return ws;
  }

  return {
    async list(userId) {
      const { index } = await readIndex(userId);
      return index.workspaces.map(publicWorkspace);
    },

    /** drawingId -> workspaceId for workspaces that exist. */
    async assignments(userId) {
      const { index } = await readIndex(userId);
      const known = new Set(index.workspaces.map((w) => w.id));
      return Object.fromEntries(Object.entries(index.assignments).filter(([, ws]) => known.has(ws)));
    },

    async exists(userId, workspaceId) {
      const { index } = await readIndex(userId);
      requireTarget(index, workspaceId);
    },

    /**
     * Single-read lookup for duplicating a drawing: returns null when
     * unassigned or if the referenced workspace no longer exists, and throws
     * 409 if that workspace is being deleted.
     */
    async assignmentForDuplicate(userId, drawingId) {
      const { index } = await readIndex(userId);
      const workspaceId = index.assignments[drawingId];
      if (!workspaceId) return null;
      const ws = findWorkspace(index, workspaceId);
      if (!ws) return null;
      if (ws.deleteMode) throw new HttpError(409, "The workspace is being deleted");
      return workspaceId;
    },

    create(userId, rawName) {
      const name = normalizeWorkspaceName(rawName);
      return updateIndex(userId, (index) => {
        if (index.workspaces.some((w) => nameKey(w.name) === nameKey(name))) {
          throw new HttpError(409, "A workspace with this name already exists");
        }
        if (index.workspaces.length >= MAX_WORKSPACES) {
          throw new HttpError(409, `You can have at most ${MAX_WORKSPACES} workspaces`);
        }
        let id;
        do id = randomBytes(9).toString("base64url");
        while (findWorkspace(index, id));
        const ws = { id, name, createdAt: new Date().toISOString(), deleteMode: null };
        index.workspaces.push(ws);
        return publicWorkspace(ws);
      });
    },

    rename(userId, workspaceId, rawName) {
      const name = normalizeWorkspaceName(rawName);
      return updateIndex(userId, (index) => {
        const ws = requireTarget(index, workspaceId);
        if (index.workspaces.some((w) => w.id !== ws.id && nameKey(w.name) === nameKey(name))) {
          throw new HttpError(409, "A workspace with this name already exists");
        }
        ws.name = name;
        return publicWorkspace(ws);
      });
    },

    /**
     * mode: undefined (only for an empty workspace), "unassign" (its drawings
     * move to Personal, one atomic write) or "delete" (its drawings are
     * deleted too). "delete" first persists deleteMode, which freezes the
     * membership; a retry after a partial failure finishes the job.
     */
    async delete(userId, workspaceId, mode, logger = console) {
      if (mode !== undefined && mode !== "delete" && mode !== "unassign") {
        throw new HttpError(400, 'drawings must be "delete" or "unassign"');
      }
      const plan = await updateIndex(userId, async (index) => {
        const ws = findWorkspace(index, workspaceId);
        if (!ws) throw new HttpError(404, "Workspace not found");
        if (ws.deleteMode === "delete" && mode !== "delete") {
          throw new HttpError(409, "The workspace is being deleted with its drawings; retry with drawings=delete");
        }
        const existing = await listDrawingIds(userId);
        const members = Object.keys(index.assignments).filter((id) => index.assignments[id] === ws.id);
        const live = members.filter((id) => existing.has(id));
        if (live.length === 0 || mode === "unassign") {
          index.workspaces = index.workspaces.filter((w) => w !== ws);
          return { done: true };
        }
        if (!mode) {
          throw new HttpError(409, "The workspace contains drawings; choose drawings=delete or drawings=unassign", {
            drawingCount: live.length,
          });
        }
        ws.deleteMode = "delete";
        return { done: false, members };
      });
      if (plan.done) return;
      for (const id of plan.members) {
        await store.delete(`${drawingsPrefix(userId)}${id}`);
        await store
          .delete(thumbnailBlobName(userId, id))
          .catch((err) => logger.warn(`[workspaces] could not delete thumbnail for ${id}: ${err?.message ?? err}`));
      }
      await updateIndex(userId, (index) => {
        index.workspaces = index.workspaces.filter((w) => w.id !== workspaceId);
      });
    },

    /** Assigns a just-created drawing (Personal needs no write). */
    assignNew(userId, drawingId, workspaceId) {
      return updateIndex(userId, (index) => {
        requireTarget(index, workspaceId);
        index.assignments[drawingId] = workspaceId;
      });
    },

    /**
     * Moves drawings to workspaceId (null = Personal). A missing target
     * fails the whole request; drawings that don't exist or whose current
     * workspace is being deleted are reported in failed[] and the rest move.
     */
    move(userId, drawingIds, workspaceId) {
      return updateIndex(userId, async (index) => {
        if (workspaceId !== null) requireTarget(index, workspaceId);
        const existing = await listDrawingIds(userId);
        for (const id of Object.keys(index.assignments)) {
          if (!existing.has(id)) delete index.assignments[id];
        }
        const moved = [];
        const failed = [];
        for (const id of drawingIds) {
          if (!existing.has(id)) {
            failed.push({ id, status: 404, error: "Drawing not found" });
            continue;
          }
          const current = index.assignments[id] && findWorkspace(index, index.assignments[id]);
          if (current?.deleteMode && current.id !== workspaceId) {
            failed.push({ id, status: 409, error: "Its workspace is being deleted" });
            continue;
          }
          if (workspaceId === null) delete index.assignments[id];
          else index.assignments[id] = workspaceId;
          moved.push(id);
        }
        return { moved, failed };
      });
    },

    /**
     * Restores a deleted drawing and clears any stale or deleting workspace
     * assignment under the same per-user lock, so a concurrent workspace
     * delete retry cannot interleave and re-delete the restored drawing.
     */
    restoreDrawing(userId, drawingId, undeleteFn) {
      return withUserLock(userId, async () => {
        const restored = await undeleteFn();
        if (!restored) return { restored: null, workspaceId: null };
        const workspaceId = await casIndex(userId, (index) => {
          const current = index.assignments[drawingId];
          if (!current) return null;
          const ws = findWorkspace(index, current);
          if (!ws || ws.deleteMode) {
            delete index.assignments[drawingId];
            return null;
          }
          return current;
        });
        return { restored, workspaceId };
      });
    },

    /**
     * Deletes a drawing and drops its assignment while holding the user's
     * lock, so a concurrent move either sees the drawing gone or commits
     * before it is deleted. Returns false if the drawing didn't exist.
     */
    deleteDrawing(userId, drawingId, logger = console) {
      return withUserLock(userId, async () => {
        if (!(await store.delete(`${drawingsPrefix(userId)}${drawingId}`))) return false;
        // Best effort: remove optional raster thumbnail and unassign.
        await store
          .delete(thumbnailBlobName(userId, drawingId))
          .catch((err) => logger.warn(`[workspaces] could not delete thumbnail for ${drawingId}: ${err?.message ?? err}`));
        await casIndex(userId, (index) => {
          delete index.assignments[drawingId];
        }).catch((err) => logger.warn(`[workspaces] could not unassign deleted drawing: ${err?.message ?? err}`));
        return true;
      });
    },
  };
}
