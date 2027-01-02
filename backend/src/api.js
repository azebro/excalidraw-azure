import { randomBytes, randomInt } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { AlreadyExistsError, PreconditionFailedError } from "./blobStore.js";
import { createWorkspaceService, HttpError, isValidId, MAX_BULK_MOVE } from "./workspaces.js";

// HTTP storage API compatible with the kitsteam/kiliandeca
// "excalidraw-storage-backend" contract used by the Excalidraw frontend
// (STORAGE_BACKEND=http). All payloads are opaque bytes that were encrypted
// in the browser; the server never sees the decryption keys.
//
// The /me routes add a per-user "My drawings" library. These are NOT
// end-to-end encrypted: the scene JSON is stored as-is (Azure encrypts it at
// rest) under users/<userId>/, where userId is the Entra object ID that
// Container Apps Easy Auth injects as X-MS-CLIENT-PRINCIPAL-ID (clients
// cannot set that header themselves).

const ID = "([A-Za-z0-9_-]{1,128})";
const VERSION_SEG = "([^/]{1,128})";
const PREFIX = "(rooms|shareLinks)";
const API = "/api/v2";

// kind -> which size limit applies to the request body
const routes = [
  { method: "GET", re: new RegExp(`^${API}/health$`), handler: health },
  { method: "POST", re: new RegExp(`^${API}/scenes/?$`), kind: "scene", handler: createScene },
  { method: "GET", re: new RegExp(`^${API}/scenes/${ID}$`), handler: (ctx, id) => sendBlob(ctx, `scenes/${id}`) },
  { method: "GET", re: new RegExp(`^${API}/rooms/${ID}$`), handler: (ctx, id) => sendBlob(ctx, `rooms/${id}`, "no-store") },
  { method: "PUT", re: new RegExp(`^${API}/rooms/${ID}$`), kind: "scene", handler: putRoom },
  // Prefixed file routes first (more specific).
  { method: "GET", re: new RegExp(`^${API}/files/${PREFIX}/${ID}/${ID}$`), handler: getPrefixedFile },
  { method: "PUT", re: new RegExp(`^${API}/files/${PREFIX}/${ID}/${ID}$`), kind: "file", handler: putPrefixedFile },
  { method: "PATCH", re: new RegExp(`^${API}/files/${PREFIX}/${ID}/${ID}/timestamp$`), handler: touchPrefixedFile },
  // Legacy flat file routes.
  { method: "GET", re: new RegExp(`^${API}/files/${ID}$`), handler: (ctx, id) => sendBlob(ctx, `files/${id}`) },
  { method: "PUT", re: new RegExp(`^${API}/files/${ID}$`), kind: "file", handler: putFlatFile },
  { method: "PATCH", re: new RegExp(`^${API}/files/${ID}/timestamp$`), handler: touchFlatFile },
  // Per-user drawings library (requires an authenticated user).
  { method: "GET", re: new RegExp(`^${API}/me$`), auth: true, handler: getMe },
  { method: "GET", re: new RegExp(`^${API}/me/library/?$`), auth: true, handler: getLibrary },
  { method: "PUT", re: new RegExp(`^${API}/me/library/?$`), auth: true, kind: "library", handler: putLibrary },
  { method: "GET", re: new RegExp(`^${API}/me/preferences/?$`), auth: true, handler: getPreferences },
  { method: "PUT", re: new RegExp(`^${API}/me/preferences/?$`), auth: true, kind: "meta", handler: putPreferences },
  { method: "GET", re: new RegExp(`^${API}/me/drawings/?$`), auth: true, handler: listDrawings },
  { method: "POST", re: new RegExp(`^${API}/me/drawings/?$`), auth: true, kind: "drawing", handler: createDrawing },
  { method: "GET", re: new RegExp(`^${API}/me/drawings/${ID}$`), auth: true, handler: getDrawing },
  { method: "PUT", re: new RegExp(`^${API}/me/drawings/${ID}$`), auth: true, kind: "drawing", handler: putDrawing },
  { method: "GET", re: new RegExp(`^${API}/me/drawings/${ID}/thumbnail/?$`), auth: true, handler: getThumbnail },
  { method: "PUT", re: new RegExp(`^${API}/me/drawings/${ID}/thumbnail/?$`), auth: true, kind: "thumbnail", handler: putThumbnail },
  { method: "POST", re: new RegExp(`^${API}/me/drawings/${ID}/duplicate$`), auth: true, kind: "drawing", handler: duplicateDrawing },
  { method: "GET", re: new RegExp(`^${API}/me/drawings/${ID}/versions/?$`), auth: true, handler: listDrawingVersions },
  { method: "GET", re: new RegExp(`^${API}/me/drawings/${ID}/versions/${VERSION_SEG}$`), auth: true, handler: getDrawingVersion },
  { method: "POST", re: new RegExp(`^${API}/me/drawings/${ID}/versions/${VERSION_SEG}/restore$`), auth: true, kind: "drawing", handler: restoreDrawingVersion },
  { method: "PATCH", re: new RegExp(`^${API}/me/drawings/${ID}$`), auth: true, kind: "meta", handler: renameDrawing },
  { method: "DELETE", re: new RegExp(`^${API}/me/drawings/${ID}$`), auth: true, handler: deleteDrawing },
  { method: "GET", re: new RegExp(`^${API}/me/trash/?$`), auth: true, handler: listTrash },
  { method: "POST", re: new RegExp(`^${API}/me/trash/${ID}/restore$`), auth: true, kind: "drawing", handler: restoreTrashDrawing },
  { method: "PUT", re: new RegExp(`^${API}/me/drawings/${ID}/workspace$`), auth: true, kind: "meta", handler: moveDrawing },
  { method: "POST", re: new RegExp(`^${API}/me/drawing-moves/?$`), auth: true, kind: "meta", handler: moveDrawings },
  // Personal workspaces grouping the drawings (see workspaces.js).
  { method: "GET", re: new RegExp(`^${API}/me/workspaces/?$`), auth: true, handler: listWorkspaces },
  { method: "POST", re: new RegExp(`^${API}/me/workspaces/?$`), auth: true, kind: "meta", handler: createWorkspace },
  { method: "PATCH", re: new RegExp(`^${API}/me/workspaces/${ID}$`), auth: true, kind: "meta", handler: renameWorkspace },
  { method: "DELETE", re: new RegExp(`^${API}/me/workspaces/${ID}$`), auth: true, handler: deleteWorkspace },
];

const USER_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const VERSION_ID_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?Z$/;
const MAX_NAME_LENGTH = 120;
const MAX_VERSIONS = 50;
const MAX_LIBRARY_ITEMS = 5000;
const DEFAULT_LIBRARY_LIMIT = 10 * 1024 * 1024;
const DEFAULT_THUMBNAIL_LIMIT = 256 * 1024;
const MAX_THUMBNAIL_DIMENSION = 4096;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_NAME = "Untitled drawing";
const META_LIMIT = 8 * 1024;

/**
 * Bounds the total number of request-body bytes buffered in memory at once
 * across all concurrent uploads, so a burst of large uploads gets a 503
 * instead of exhausting the (single) replica's memory.
 */
export class UploadBudget {
  constructor(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("maxBytes must be a non-negative safe integer");
    }
    this.maxBytes = maxBytes;
    this.used = 0;
  }
  tryAcquire(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError("bytes must be a non-negative safe integer");
    }
    if (this.used + bytes > this.maxBytes) return false;
    this.used += bytes;
    return true;
  }
  release(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
    this.used = Math.max(0, this.used - bytes);
  }
}

/**
 * Identity of the signed-in user as injected by Easy Auth. devUserId is a
 * local-development fallback only and must never be configured in Azure.
 */
export function getUser(req, devUserId) {
  const id = req.headers["x-ms-client-principal-id"] ?? devUserId;
  if (typeof id !== "string" || !USER_ID_RE.test(id)) return null;
  const name = req.headers["x-ms-client-principal-name"];
  return { id: id.toLowerCase(), name: typeof name === "string" ? name : id === devUserId ? "Local developer" : "" };
}

export function createApiHandler({ store, limits, budget, logger = console, devUserId }) {
  const effectiveLimits = { library: DEFAULT_LIBRARY_LIMIT, thumbnail: DEFAULT_THUMBNAIL_LIMIT, ...limits };
  const workspaces = createWorkspaceService(store);
  return async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (!path.startsWith(`${API}/`)) return false;

    const sameRoute = routes.filter((r) => r.re.test(path));
    const route = sameRoute.find((r) => r.method === req.method);
    if (!route) {
      req.resume();
      if (sameRoute.length) {
        res.setHeader("Allow", [...new Set(sameRoute.map((r) => r.method))].join(", "));
        json(res, 405, { error: "Method Not Allowed" });
      } else {
        json(res, 404, { error: "Not Found" });
      }
      return true;
    }

    const params = path.match(route.re).slice(1);
    const user = route.auth ? getUser(req, devUserId) : null;
    if (route.auth && !user) {
      req.resume();
      json(res, 401, { error: "Unauthorized" });
      return true;
    }
    const limit = route.kind === "meta" ? META_LIMIT : route.kind ? effectiveLimits[route.kind] : 0;
    const ctx = { req, res, store, workspaces, logger, limit, limits: effectiveLimits, budget, user, query: url.searchParams, heldBytes: 0 };
    try {
      await route.handler(ctx, ...params);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!req.complete) req.resume();
        if (err.body.retryAfter) res.setHeader("Retry-After", String(err.body.retryAfter));
        const { retryAfter, ...extra } = err.body;
        json(res, err.status, { error: err.message, ...extra });
      } else if (err instanceof PayloadTooLarge) {
        if (!req.complete) req.resume();
        json(res, 413, { error: "Payload Too Large", error_class: "RequestTooLargeError" });
      } else if (err instanceof BadRequest) {
        if (!req.complete) req.resume();
        json(res, 400, { error: err.message });
      } else if (err instanceof PreconditionFailedError) {
        if (!req.complete) req.resume();
        json(res, 412, { error: err.message || "Drawing was changed elsewhere" });
      } else if (err instanceof AlreadyExistsError) {
        json(res, 409, { error: err.message });
      } else if (err instanceof ServerBusy) {
        res.setHeader("Retry-After", "2");
        json(res, 503, { error: "Server busy, retry shortly" });
      } else {
        logger.error(`[api] ${req.method} ${path} failed:`, err?.message ?? err);
        if (!res.headersSent) json(res, 500, { error: "Internal Server Error" });
        else res.destroy();
      }
    } finally {
      // Request bodies stay reserved until the handler no longer holds them,
      // even if the client disconnected meanwhile.
      budget.release(ctx.heldBytes);
    }
    return true;
  };
}

// --- handlers -----------------------------------------------------------------

async function health({ res, store, logger }) {
  try {
    await store.ping();
    json(res, 200, { status: "ok" });
  } catch (err) {
    logger.error("[health] storage check failed:", err?.message ?? err);
    json(res, 503, { status: "storage-unavailable" });
  }
}

async function createScene(ctx) {
  const body = await readBody(ctx);
  // The Excalidraw frontend only supports numeric share-link IDs.
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = Array.from({ length: 16 }, () => randomInt(10)).join("");
    if (await ctx.store.put(`scenes/${id}`, body, { ifNotExists: true })) {
      return json(ctx.res, 200, { id });
    }
  }
  throw new Error("Could not allocate a unique scene id");
}

async function putRoom(ctx, id) {
  await ctx.store.put(`rooms/${id}`, await readBody(ctx));
  json(ctx.res, 200, { id });
}

async function getPrefixedFile(ctx, prefix, prefixId, id) {
  if (await trySendBlob(ctx, `files/${prefix}/${prefixId}/${id}`)) return;
  // Legacy collab data was stored under the flat key.
  if (prefix === "rooms" && (await trySendBlob(ctx, `files/${id}`))) return;
  notFound(ctx.res);
}

async function putPrefixedFile(ctx, prefix, prefixId, id) {
  await ctx.store.put(`files/${prefix}/${prefixId}/${id}`, await readBody(ctx));
  json(ctx.res, 200, { id, prefix });
}

// Blob storage has no TTL here (data is kept forever, protected by
// versioning + soft delete), so "touch" only needs to confirm existence.
async function touchPrefixedFile(ctx, prefix, prefixId, id) {
  const found =
    (await ctx.store.exists(`files/${prefix}/${prefixId}/${id}`)) ||
    (prefix === "rooms" && (await ctx.store.exists(`files/${id}`)));
  if (!found) return notFound(ctx.res);
  json(ctx.res, 200, { id, prefix, updatedAt: new Date().toISOString() });
}

async function putFlatFile(ctx, id) {
  await ctx.store.put(`files/${id}`, await readBody(ctx));
  json(ctx.res, 200, { id });
}

async function touchFlatFile(ctx, id) {
  if (!(await ctx.store.exists(`files/${id}`))) return notFound(ctx.res);
  json(ctx.res, 200, { id, updatedAt: new Date().toISOString() });
}

// --- per-user drawings ----------------------------------------------------------

const drawingsPrefix = (user) => `users/${user.id}/drawings/`;
const libraryBlobName = (user) => `users/${user.id}/library.json`;
const preferencesBlobName = (user) => `users/${user.id}/preferences.json`;
const thumbnailBlobName = (user, id) => `users/${user.id}/thumbnails/${id}`;

const PREF_TOP_KEYS = new Set(["version", "themeMode", "gridModeEnabled", "gridSize", "gridStep", "defaultElementStyles"]);
const PREF_STYLE_KEYS = new Set([
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "fontFamily",
  "opacity",
]);
const PREF_THEME_MODES = new Set(["light", "dark", "system"]);
const PREF_FILL_STYLES = new Set(["hachure", "cross-hatch", "solid", "zigzag"]);
const PREF_STROKE_STYLES = new Set(["solid", "dashed", "dotted"]);
const PREF_FONT_FAMILIES = new Set([1, 2, 3, 5, 6, 7, 8, 9, 10]);
const PREF_COLOR_RE = /^(transparent|#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8})$/;

const normalizeEtag = (etag) => String(etag ?? "").trim().replace(/^W\//i, "").replace(/^"|"$/g, "");

function matchesIfNoneMatch(header, etag) {
  if (typeof header !== "string") return false;
  const target = normalizeEtag(etag);
  if (!target) return false;
  for (const raw of header.split(",")) {
    const token = raw.trim();
    if (!token) continue;
    if (token === "*" || normalizeEtag(token) === target) return true;
  }
  return false;
}

function detectThumbnailMime(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  // PNG: 8-byte signature + 4-byte IHDR length (13) + "IHDR" + width + height + 5 bytes (>= 33 bytes).
  if (
    buf.length >= 33 &&
    buf.subarray(0, 8).equals(PNG_SIG) &&
    buf.readUInt32BE(8) === 13 &&
    buf.toString("ascii", 12, 16) === "IHDR"
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (
      width >= 1 &&
      width <= MAX_THUMBNAIL_DIMENSION &&
      height >= 1 &&
      height <= MAX_THUMBNAIL_DIMENSION
    ) {
      return "image/png";
    }
    return null;
  }
  // WebP: "RIFF" + uint32LE file size + "WEBP" + ("VP8 " | "VP8L" | "VP8X") + uint32LE chunk size (>= 20 bytes).
  if (
    buf.length >= 20 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    const riffSize = buf.readUInt32LE(4);
    const chunkSize = buf.readUInt32LE(16);
    if (riffSize < 12 || riffSize + 8 > buf.length || chunkSize + 20 > buf.length) {
      return null;
    }
    let width = 0;
    let height = 0;
    if (chunk === "VP8 ") {
      // Lossy keyframe: 3-byte frame tag (bit 0 = 0), 3-byte start code 0x9d 0x01 0x2a, LE16 w/h (14-bit).
      if (
        chunkSize < 10 ||
        buf.length < 30 ||
        (buf[20] & 0x01) !== 0 ||
        buf[23] !== 0x9d ||
        buf[24] !== 0x01 ||
        buf[25] !== 0x2a
      ) {
        return null;
      }
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === "VP8L") {
      // Lossless: signature 0x2f, then 14-bit (width-1) and 14-bit (height-1).
      if (chunkSize < 5 || buf.length < 25 || buf[20] !== 0x2f) {
        return null;
      }
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (chunk === "VP8X") {
      // Extended: 4-byte flags/reserved, 24-bit LE (width-1), 24-bit LE (height-1).
      if (chunkSize < 10 || buf.length < 30) {
        return null;
      }
      width = buf.readUIntLE(24, 3) + 1;
      height = buf.readUIntLE(27, 3) + 1;
    } else {
      return null;
    }
    if (
      width >= 1 &&
      width <= MAX_THUMBNAIL_DIMENSION &&
      height >= 1 &&
      height <= MAX_THUMBNAIL_DIMENSION
    ) {
      return "image/webp";
    }
    return null;
  }
  return null;
}

function parseVersionId(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new BadRequest("Invalid version id");
  }
  const match = decoded.match(VERSION_ID_RE);
  if (!match) throw new BadRequest("Invalid version id");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new BadRequest("Invalid version id");
  }
  return decoded;
}

async function readBlobBuffer(ctx, blob, maxBytes = ctx.limit) {
  const { budget } = ctx;
  let consumed = false;
  const noopError = () => {};
  blob.stream.on("error", noopError);
  try {
    if (!Number.isSafeInteger(blob.length) || blob.length < 0 || blob.length > maxBytes) {
      throw new PayloadTooLarge();
    }
    if (!budget.tryAcquire(blob.length)) {
      throw new ServerBusy();
    }
    ctx.heldBytes += blob.length;
    const cap = blob.length;
    consumed = true;
    blob.stream.removeListener("error", noopError);
    return await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        blob.stream.destroy();
        reject(err);
      };
      blob.stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > cap) {
          fail(new PayloadTooLarge());
          return;
        }
        chunks.push(chunk);
      });
      blob.stream.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, size));
      });
      blob.stream.on("error", fail);
      blob.stream.on("close", () => {
        if (!settled) fail(new Error("Blob stream closed prematurely"));
      });
    });
  } finally {
    if (consumed) {
      blob.stream.removeListener("error", noopError);
    } else {
      // Keep noopError attached so an async 'error' emitted during destroy()
      // cannot crash the process.
      blob.stream.destroy();
    }
  }
}

function truncateUtf16Safe(str, maxLen) {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, "");
}

function normalizeName(raw) {
  const collapsed = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = truncateUtf16Safe(collapsed, MAX_NAME_LENGTH).trim();
  return name || DEFAULT_NAME;
}

function copyDrawingName(baseName) {
  const suffix = " (copy)";
  const trimmedBase = truncateUtf16Safe(baseName, MAX_NAME_LENGTH - suffix.length).trimEnd();
  return normalizeName(`${trimmedBase}${suffix}`);
}

function decodeName(metadata) {
  try {
    return normalizeName(decodeURIComponent(metadata?.name ?? ""));
  } catch {
    return DEFAULT_NAME;
  }
}

const nameMetadata = (name) => ({ name: encodeURIComponent(name) });

function drawingInfo(id, { etag, size, metadata, lastModified }, extra = {}) {
  return {
    id,
    name: decodeName(metadata),
    updatedAt: new Date(lastModified ?? Date.now()).toISOString(),
    size,
    etag,
    ...extra,
  };
}

async function readJson(ctx, hint) {
  const body = await readBody(ctx);
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to BadRequest below.
  }
  throw new BadRequest(`Body must be JSON: ${hint}`);
}

function parseWorkspaceId(value) {
  if (value === null) return null;
  if (!isValidId(value)) throw new BadRequest("workspaceId must be a workspace id or null");
  return value;
}

async function deleteWithRetry(store, name, logger) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await store.delete(name);
      return;
    } catch (err) {
      if (attempt === 2) {
        logger.error(`[api] could not remove ${name} after a failed workspace assignment; it is left in Personal: ${err?.message ?? err}`);
      }
    }
  }
}

async function readScene(ctx) {
  const body = await readBody(ctx);
  let scene;
  try {
    scene = JSON.parse(body.toString("utf8"));
  } catch {
    throw new BadRequest("Body must be Excalidraw scene JSON");
  }
  if (!scene || typeof scene !== "object" || !Array.isArray(scene.elements)) {
    throw new BadRequest("Body must be Excalidraw scene JSON");
  }
  return body;
}

async function getMe({ res, user }) {
  json(res, 200, { id: user.id, name: user.name });
}

async function getLibrary({ res, store, user }) {
  const blob = await store.openRead(libraryBlobName(user));
  if (!blob) return json(res, 404, { error: "Library not found" });
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": blob.length,
    "Cache-Control": "no-store",
    ETag: blob.etag,
    "X-Library-Updated-At": new Date(blob.lastModified ?? Date.now()).toISOString(),
  });
  await pipeline(blob.stream, res);
}

async function readLibrary(ctx) {
  const body = await readBody(ctx);
  let parsed;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new BadRequest("Body must be Excalidraw library JSON with a libraryItems array");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.libraryItems)) {
    throw new BadRequest("Body must be Excalidraw library JSON with a libraryItems array");
  }
  if (parsed.libraryItems.length > MAX_LIBRARY_ITEMS) {
    throw new BadRequest(`Library may contain at most ${MAX_LIBRARY_ITEMS} items`);
  }
  for (const item of parsed.libraryItems) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.id !== "string" ||
      !item.id.trim() ||
      item.id.length > 128 ||
      !Array.isArray(item.elements) ||
      !item.elements.every((el) => el && typeof el === "object" && !Array.isArray(el))
    ) {
      throw new BadRequest("Body must be Excalidraw library JSON with a libraryItems array");
    }
  }
  return { body, itemCount: parsed.libraryItems.length };
}

async function putLibrary(ctx) {
  const { req, res, store, user } = ctx;
  const ifMatch = req.headers["if-match"];
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifMatch !== undefined && ifNoneMatch !== undefined) {
    throw new BadRequest("Cannot specify both If-Match and If-None-Match");
  }
  if (ifNoneMatch !== undefined && (typeof ifNoneMatch !== "string" || ifNoneMatch.trim() !== "*")) {
    throw new BadRequest('Only If-None-Match: "*" is supported');
  }
  if (ifMatch !== undefined && (typeof ifMatch !== "string" || ifMatch.trim() === "")) {
    throw new BadRequest("If-Match header must not be empty");
  }

  const blobName = libraryBlobName(user);
  const trimmedIfMatch = typeof ifMatch === "string" ? ifMatch.trim() : "";
  const isStrongQuotedIfMatch = /^"[^"]+"$/.test(trimmedIfMatch);

  // Fast-fail preconditions before buffering up to 10 MiB into UploadBudget;
  // conditional headers are still passed to store.put for atomicity.
  if (ifNoneMatch !== undefined) {
    if (await store.exists(blobName)) {
      throw new PreconditionFailedError("Library was changed elsewhere");
    }
  } else if (ifMatch !== undefined && trimmedIfMatch !== "*" && !isStrongQuotedIfMatch) {
    const current = await store.getProperties(blobName);
    if (!current || normalizeEtag(trimmedIfMatch) !== normalizeEtag(current.etag)) {
      throw new PreconditionFailedError("Library was changed elsewhere");
    }
  }

  const { body, itemCount } = await readLibrary(ctx);
  let etag;
  if (ifNoneMatch !== undefined) {
    etag = await store.put(blobName, body, { ifNotExists: true, contentType: "application/json" });
    if (!etag) throw new PreconditionFailedError("Library was changed elsewhere");
  } else if (ifMatch !== undefined) {
    try {
      if (trimmedIfMatch === "*") {
        etag = await store.put(blobName, body, { ifMatch: "*", contentType: "application/json" });
      } else if (isStrongQuotedIfMatch) {
        etag = await store.put(blobName, body, { ifMatch: trimmedIfMatch, contentType: "application/json" });
      } else {
        const current = await store.getProperties(blobName);
        if (!current || normalizeEtag(trimmedIfMatch) !== normalizeEtag(current.etag)) {
          throw new PreconditionFailedError("Library was changed elsewhere");
        }
        etag = await store.put(blobName, body, { ifMatch: current.etag, contentType: "application/json" });
      }
    } catch (err) {
      if (err instanceof PreconditionFailedError) {
        throw new PreconditionFailedError("Library was changed elsewhere");
      }
      throw err;
    }
  } else {
    etag = await store.put(blobName, body, { contentType: "application/json" });
  }
  res.setHeader("ETag", etag);
  json(res, 200, {
    itemCount,
    size: body.length,
    etag,
    updatedAt: new Date().toISOString(),
  });
}

async function getPreferences({ res, store, user }) {
  const blob = await store.openRead(preferencesBlobName(user));
  if (!blob) return json(res, 404, { error: "Preferences not found" });
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": blob.length,
    "Cache-Control": "no-store",
    ETag: blob.etag,
    "X-Preferences-Updated-At": new Date(blob.lastModified ?? Date.now()).toISOString(),
  });
  await pipeline(blob.stream, res);
}

const normalizeZero = (n) => (Object.is(n, -0) ? 0 : n);

async function readPreferences(ctx) {
  const raw = await readBody(ctx);
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BadRequest("Body must be preferences JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequest("Body must be preferences JSON object");
  }
  for (const key of Object.keys(parsed)) {
    if (!PREF_TOP_KEYS.has(key)) {
      throw new BadRequest(`Unknown preference key: ${key}`);
    }
  }
  const canonical = { version: 1 };
  if (Object.prototype.hasOwnProperty.call(parsed, "version") && parsed.version !== 1) {
    throw new BadRequest("version must be 1");
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "themeMode")) {
    if (typeof parsed.themeMode !== "string" || !PREF_THEME_MODES.has(parsed.themeMode)) {
      throw new BadRequest("themeMode must be 'light', 'dark', or 'system'");
    }
    canonical.themeMode = parsed.themeMode;
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "gridModeEnabled")) {
    if (typeof parsed.gridModeEnabled !== "boolean") {
      throw new BadRequest("gridModeEnabled must be a boolean");
    }
    canonical.gridModeEnabled = parsed.gridModeEnabled;
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "gridSize")) {
    const v = parsed.gridSize;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 200) {
      throw new BadRequest("gridSize must be an integer between 1 and 200");
    }
    canonical.gridSize = normalizeZero(v);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "gridStep")) {
    const v = parsed.gridStep;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 20) {
      throw new BadRequest("gridStep must be an integer between 1 and 20");
    }
    canonical.gridStep = normalizeZero(v);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "defaultElementStyles")) {
    const styles = parsed.defaultElementStyles;
    if (!styles || typeof styles !== "object" || Array.isArray(styles)) {
      throw new BadRequest("defaultElementStyles must be an object");
    }
    const styleKeys = Object.keys(styles);
    for (const key of styleKeys) {
      if (!PREF_STYLE_KEYS.has(key)) {
        throw new BadRequest(`Unknown style key: ${key}`);
      }
    }
    const cleanStyles = {};
    for (const colorKey of ["strokeColor", "backgroundColor"]) {
      if (Object.prototype.hasOwnProperty.call(styles, colorKey)) {
        const v = styles[colorKey];
        if (typeof v !== "string" || !PREF_COLOR_RE.test(v)) {
          throw new BadRequest(`${colorKey} must be a valid hex color or 'transparent'`);
        }
        cleanStyles[colorKey] = v;
      }
    }
    if (Object.prototype.hasOwnProperty.call(styles, "fillStyle")) {
      const v = styles.fillStyle;
      if (typeof v !== "string" || !PREF_FILL_STYLES.has(v)) {
        throw new BadRequest("fillStyle must be 'hachure', 'cross-hatch', 'solid', or 'zigzag'");
      }
      cleanStyles.fillStyle = v;
    }
    if (Object.prototype.hasOwnProperty.call(styles, "strokeWidth")) {
      const v = styles.strokeWidth;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0.5 || v > 20) {
        throw new BadRequest("strokeWidth must be a finite number between 0.5 and 20");
      }
      cleanStyles.strokeWidth = normalizeZero(v);
    }
    if (Object.prototype.hasOwnProperty.call(styles, "strokeStyle")) {
      const v = styles.strokeStyle;
      if (typeof v !== "string" || !PREF_STROKE_STYLES.has(v)) {
        throw new BadRequest("strokeStyle must be 'solid', 'dashed', or 'dotted'");
      }
      cleanStyles.strokeStyle = v;
    }
    if (Object.prototype.hasOwnProperty.call(styles, "roughness")) {
      const v = styles.roughness;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 2) {
        throw new BadRequest("roughness must be 0, 1, or 2");
      }
      cleanStyles.roughness = normalizeZero(v);
    }
    if (Object.prototype.hasOwnProperty.call(styles, "fontFamily")) {
      const v = styles.fontFamily;
      if (typeof v !== "number" || !Number.isInteger(v) || !PREF_FONT_FAMILIES.has(v)) {
        throw new BadRequest("fontFamily must be a supported Excalidraw font family id");
      }
      cleanStyles.fontFamily = normalizeZero(v);
    }
    if (Object.prototype.hasOwnProperty.call(styles, "opacity")) {
      const v = styles.opacity;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 100) {
        throw new BadRequest("opacity must be an integer between 0 and 100");
      }
      cleanStyles.opacity = normalizeZero(v);
    }
    if (Object.keys(cleanStyles).length > 0) {
      canonical.defaultElementStyles = cleanStyles;
    }
  }
  const body = Buffer.from(JSON.stringify(canonical), "utf8");
  return { body, preferences: canonical };
}

async function putPreferences(ctx) {
  const { req, res, store, user } = ctx;
  const ifMatch = req.headers["if-match"];
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifMatch !== undefined && ifNoneMatch !== undefined) {
    throw new BadRequest("Cannot specify both If-Match and If-None-Match");
  }
  if (ifNoneMatch !== undefined && (typeof ifNoneMatch !== "string" || ifNoneMatch.trim() !== "*")) {
    throw new BadRequest('Only If-None-Match: "*" is supported');
  }
  if (ifMatch !== undefined && (typeof ifMatch !== "string" || ifMatch.trim() === "")) {
    throw new BadRequest("If-Match header must not be empty");
  }

  const blobName = preferencesBlobName(user);
  const trimmedIfMatch = typeof ifMatch === "string" ? ifMatch.trim() : "";
  const isStrongQuotedIfMatch = /^"[^"]+"$/.test(trimmedIfMatch);

  // Preferences are capped at META_LIMIT (8 KiB), so validate the body first
  // (returning 400/413 for bad/oversized payloads) before one conditional write.
  const { body, preferences } = await readPreferences(ctx);
  let etag;
  if (ifNoneMatch !== undefined) {
    etag = await store.put(blobName, body, { ifNotExists: true, contentType: "application/json" });
    if (!etag) throw new PreconditionFailedError("Preferences were changed elsewhere");
  } else if (ifMatch !== undefined) {
    try {
      if (trimmedIfMatch === "*") {
        etag = await store.put(blobName, body, { ifMatch: "*", contentType: "application/json" });
      } else if (isStrongQuotedIfMatch) {
        etag = await store.put(blobName, body, { ifMatch: trimmedIfMatch, contentType: "application/json" });
      } else {
        const current = await store.getProperties(blobName);
        if (!current || normalizeEtag(trimmedIfMatch) !== normalizeEtag(current.etag)) {
          throw new PreconditionFailedError("Preferences were changed elsewhere");
        }
        etag = await store.put(blobName, body, { ifMatch: current.etag, contentType: "application/json" });
      }
    } catch (err) {
      if (err instanceof PreconditionFailedError) {
        throw new PreconditionFailedError("Preferences were changed elsewhere");
      }
      throw err;
    }
  } else {
    etag = await store.put(blobName, body, { contentType: "application/json" });
  }
  res.setHeader("ETag", etag);
  json(res, 200, {
    preferences,
    size: body.length,
    etag,
    updatedAt: new Date().toISOString(),
  });
}

async function listDrawings({ res, store, workspaces, user }) {
  const prefix = drawingsPrefix(user);
  const [blobs, assignments] = await Promise.all([store.list(prefix), workspaces.assignments(user.id)]);
  const drawings = blobs
    .map((b) => {
      const id = b.name.slice(prefix.length);
      return drawingInfo(id, b, { workspaceId: assignments[id] ?? null });
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  json(res, 200, { drawings });
}

async function createDrawing(ctx) {
  const { req, res, store, workspaces, logger, user, query } = ctx;
  const workspaceId = query.has("workspaceId") && query.get("workspaceId") !== "" ? query.get("workspaceId") : null;
  if (workspaceId !== null) {
    if (!isValidId(workspaceId)) {
      req.resume();
      throw new BadRequest("workspaceId must be a workspace id");
    }
    // Fail fast before uploading; assignNew re-checks under the lock.
    try {
      await workspaces.exists(user.id, workspaceId);
    } catch (err) {
      req.resume();
      throw err;
    }
  }
  const body = await readScene(ctx);
  const name = normalizeName(query.get("name"));
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = randomBytes(16).toString("base64url");
    const blobName = `${drawingsPrefix(user)}${id}`;
    const etag = await store.put(blobName, body, {
      ifNotExists: true,
      contentType: "application/json",
      metadata: nameMetadata(name),
    });
    if (etag) {
      if (workspaceId !== null) {
        try {
          await workspaces.assignNew(user.id, id, workspaceId);
        } catch (err) {
          // Never leave the drawing behind in Personal by accident.
          await deleteWithRetry(store, blobName, logger);
          if (err instanceof HttpError) throw err;
          logger.error(`[api] assigning a new drawing to a workspace failed: ${err?.message ?? err}`);
          throw new HttpError(503, "Could not save the drawing to the workspace, retry shortly", { retryAfter: 2 });
        }
      }
      res.setHeader("ETag", etag);
      return json(
        res,
        201,
        drawingInfo(id, { etag, size: body.length, metadata: nameMetadata(name), lastModified: new Date() }, { workspaceId }),
      );
    }
  }
  throw new Error("Could not allocate a unique drawing id");
}

async function getDrawing({ res, store, user }, id) {
  const blob = await store.openRead(`${drawingsPrefix(user)}${id}`);
  if (!blob) return notFound(res);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": blob.length,
    "Cache-Control": "no-store",
    ETag: blob.etag,
    "X-Drawing-Name": encodeURIComponent(decodeName(blob.metadata)),
    "X-Drawing-Updated-At": new Date(blob.lastModified ?? Date.now()).toISOString(),
  });
  await pipeline(blob.stream, res);
}

const THUMBNAIL_BASE_HEADERS = {
  "Cache-Control": "private, max-age=300",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

async function getThumbnail({ req, res, store, user }, id) {
  const thumbName = thumbnailBlobName(user, id);
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() !== "") {
    const props = await store.getProperties(thumbName);
    if (!props) return json(res, 404, { error: "Thumbnail not found" });
    if (matchesIfNoneMatch(ifNoneMatch, props.etag)) {
      res.writeHead(304, { ...THUMBNAIL_BASE_HEADERS, ETag: props.etag });
      res.end();
      return;
    }
  }
  const blob = await store.openRead(thumbName);
  if (!blob) return json(res, 404, { error: "Thumbnail not found" });
  // Defense-in-depth MIME allowlist: never serve unexpected types (e.g. SVG) from this origin.
  const contentType =
    blob.contentType === "image/webp" || blob.contentType === "image/png"
      ? blob.contentType
      : "application/octet-stream";
  res.writeHead(200, {
    ...THUMBNAIL_BASE_HEADERS,
    "Content-Type": contentType,
    "Content-Length": blob.length,
    ETag: blob.etag,
  });
  await pipeline(blob.stream, res);
}

async function putThumbnail(ctx, id) {
  const { req, res, store, user } = ctx;
  const rawCt = req.headers["content-type"];
  const declaredMime = typeof rawCt === "string" ? rawCt.split(";")[0].trim().toLowerCase() : "";
  if (
    declaredMime &&
    declaredMime !== "image/png" &&
    declaredMime !== "image/webp" &&
    declaredMime !== "application/octet-stream"
  ) {
    req.resume();
    throw new BadRequest("Thumbnail must be image/png or image/webp");
  }
  if (!(await store.exists(`${drawingsPrefix(user)}${id}`))) {
    req.resume();
    return notFound(res);
  }
  const body = await readBody(ctx);
  const detectedMime = detectThumbnailMime(body);
  if (!detectedMime) {
    throw new BadRequest("Body must be a valid PNG or WebP image");
  }
  if ((declaredMime === "image/png" || declaredMime === "image/webp") && declaredMime !== detectedMime) {
    throw new BadRequest("Content-Type does not match image bytes");
  }
  const etag = await store.put(thumbnailBlobName(user, id), body, { contentType: detectedMime });
  res.setHeader("ETag", etag);
  json(res, 200, {
    id,
    contentType: detectedMime,
    size: body.length,
    etag,
    updatedAt: new Date().toISOString(),
  });
}

async function putDrawing(ctx, id) {
  const { req, res, store, user, query } = ctx;
  const blobName = `${drawingsPrefix(user)}${id}`;
  const current = await store.getProperties(blobName);
  if (!current) {
    req.resume();
    return notFound(res);
  }
  const body = await readScene(ctx);
  const name = query.has("name") ? normalizeName(query.get("name")) : decodeName(current.metadata);
  // Optimistic concurrency: without If-Match, still refuse to resurrect a
  // drawing that was deleted (or replaced) since we looked it up.
  const etag = await store.put(blobName, body, {
    ifMatch: req.headers["if-match"] || current.etag,
    contentType: "application/json",
    metadata: nameMetadata(name),
  });
  res.setHeader("ETag", etag);
  json(res, 200, drawingInfo(id, { etag, size: body.length, metadata: nameMetadata(name), lastModified: new Date() }));
}

async function duplicateDrawing(ctx, id) {
  const { req, res, store, workspaces, logger, user } = ctx;
  req.resume();
  // Fail fast on a deleting workspace with a single index read before opening
  // the source blob stream.
  const workspaceId = await workspaces.assignmentForDuplicate(user.id, id);
  const blob = await store.openRead(`${drawingsPrefix(user)}${id}`);
  if (!blob) return notFound(res);

  const body = await readBlobBuffer(ctx, blob);

  const name = copyDrawingName(decodeName(blob.metadata));
  for (let attempt = 0; attempt < 5; attempt++) {
    const newId = randomBytes(16).toString("base64url");
    const newBlobName = `${drawingsPrefix(user)}${newId}`;
    const etag = await store.put(newBlobName, body, {
      ifNotExists: true,
      contentType: "application/json",
      metadata: nameMetadata(name),
    });
    if (etag) {
      if (workspaceId !== null) {
        try {
          await workspaces.assignNew(user.id, newId, workspaceId);
        } catch (err) {
          await deleteWithRetry(store, newBlobName, logger);
          if (err instanceof HttpError) throw err;
          logger.error(`[api] assigning duplicated drawing to a workspace failed: ${err?.message ?? err}`);
          throw new HttpError(503, "Could not save the drawing to the workspace, retry shortly", { retryAfter: 2 });
        }
      }
      try {
        const thumbBlob = await store.openRead(thumbnailBlobName(user, id));
        if (thumbBlob) {
          const thumbBytes = await readBlobBuffer(ctx, thumbBlob, ctx.limits.thumbnail);
          const thumbMime = detectThumbnailMime(thumbBytes);
          if (thumbMime) {
            await store.put(thumbnailBlobName(user, newId), thumbBytes, { contentType: thumbMime });
          }
        }
      } catch (err) {
        logger.warn(`[api] could not copy thumbnail for duplicated drawing ${newId}: ${err?.message ?? err}`);
      }
      res.setHeader("ETag", etag);
      return json(
        res,
        201,
        drawingInfo(newId, { etag, size: body.length, metadata: nameMetadata(name), lastModified: new Date() }, { workspaceId }),
      );
    }
  }
  throw new Error("Could not allocate a unique drawing id");
}

async function listDrawingVersions({ res, store, user }, id) {
  const blobName = `${drawingsPrefix(user)}${id}`;
  const { exists, versions } = await store.listVersions(blobName, { limit: MAX_VERSIONS });
  if (!exists) return notFound(res);
  json(res, 200, {
    versions: versions.map((v) => ({
      versionId: v.versionId,
      isCurrentVersion: v.isCurrentVersion,
      updatedAt: v.updatedAt,
      size: v.size,
      name: decodeName(v.metadata),
    })),
  });
}

async function getDrawingVersion({ res, store, user }, id, rawVersionId) {
  const versionId = parseVersionId(rawVersionId);
  const blobName = `${drawingsPrefix(user)}${id}`;
  if (!(await store.exists(blobName))) return notFound(res);
  const blob = await store.openReadVersion(blobName, versionId);
  if (!blob) return json(res, 404, { error: "Version not found" });
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": blob.length,
    "Cache-Control": "no-store",
    ETag: blob.etag,
    "X-Drawing-Name": encodeURIComponent(decodeName(blob.metadata)),
    "X-Drawing-Updated-At": new Date(blob.lastModified ?? Date.now()).toISOString(),
    "X-Drawing-Version-Id": versionId,
  });
  await pipeline(blob.stream, res);
}

async function restoreDrawingVersion(ctx, id, rawVersionId) {
  const { req, res, store, user } = ctx;
  req.resume();
  const versionId = parseVersionId(rawVersionId);
  const blobName = `${drawingsPrefix(user)}${id}`;
  const current = await store.getProperties(blobName);
  if (!current) return notFound(res);
  const ifMatchHeader = req.headers["if-match"];
  if (
    typeof ifMatchHeader === "string" &&
    ifMatchHeader.trim() !== "*" &&
    normalizeEtag(ifMatchHeader) !== normalizeEtag(current.etag)
  ) {
    throw new PreconditionFailedError();
  }
  const blob = await store.openReadVersion(blobName, versionId);
  if (!blob) return json(res, 404, { error: "Version not found" });
  const body = await readBlobBuffer(ctx, blob);
  // Keep the drawing's current name even when restoring an older snapshot.
  const name = decodeName(current.metadata);
  // Forward a canonical strong quoted ETag (or "*") to Azure Blob Storage so
  // weak/unquoted headers that matched normalizeEtag() above do not fail 412.
  const canonicalIfMatch =
    typeof ifMatchHeader === "string" && ifMatchHeader.trim() === "*" ? "*" : current.etag;
  const etag = await store.put(blobName, body, {
    ifMatch: canonicalIfMatch,
    contentType: "application/json",
    metadata: nameMetadata(name),
  });
  // Best-effort: remove stale thumbnail from before restore.
  await store
    .delete(thumbnailBlobName(user, id))
    .catch((err) => ctx.logger.warn(`[api] could not remove stale thumbnail for ${id}: ${err?.message ?? err}`));
  res.setHeader("ETag", etag);
  json(
    res,
    200,
    drawingInfo(id, { etag, size: body.length, metadata: nameMetadata(name), lastModified: new Date() }),
  );
}

async function listTrash({ res, store, user }) {
  const prefix = drawingsPrefix(user);
  const deleted = await store.listDeleted(prefix);
  const drawings = deleted
    .map((b) => ({
      id: b.name.slice(prefix.length),
      name: decodeName(b.metadata),
      updatedAt: new Date(b.lastModified ?? Date.now()).toISOString(),
      deletedAt: b.deletedAt ? new Date(b.deletedAt).toISOString() : null,
      size: b.size,
    }))
    .sort((a, b) => {
      const ta = new Date(a.deletedAt ?? a.updatedAt).getTime();
      const tb = new Date(b.deletedAt ?? b.updatedAt).getTime();
      if (tb !== ta) return tb - ta;
      return a.id.localeCompare(b.id);
    });
  json(res, 200, { drawings });
}

async function restoreTrashDrawing(ctx, id) {
  const { req, res, store, workspaces, limit, user } = ctx;
  req.resume();
  const blobName = `${drawingsPrefix(user)}${id}`;
  const { restored, workspaceId } = await workspaces.restoreDrawing(user.id, id, () =>
    store.undelete(blobName, {
      assertAllowed: (contentLength) => {
        if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > limit) {
          throw new PayloadTooLarge();
        }
      },
      readBuffer: (blob) => readBlobBuffer(ctx, blob),
    }),
  );
  if (!restored) return json(res, 404, { error: "Deleted drawing not found" });
  res.setHeader("ETag", restored.etag);
  json(res, 200, drawingInfo(id, restored, { workspaceId }));
}

async function renameDrawing(ctx, id) {
  const { req, res, store, user } = ctx;
  const parsed = await readJson(ctx, '{"name": "..."}');
  if ("workspaceId" in parsed) {
    throw new BadRequest(`Move drawings with PUT ${API}/me/drawings/<id>/workspace`);
  }
  if (typeof parsed.name !== "string") throw new BadRequest("Body must be JSON: {\"name\": \"...\"}");
  const name = normalizeName(parsed.name);
  const blobName = `${drawingsPrefix(user)}${id}`;
  const etag = await store.setMetadata(blobName, nameMetadata(name), { ifMatch: req.headers["if-match"] || undefined });
  if (!etag) return notFound(res);
  const props = await store.getProperties(blobName);
  res.setHeader("ETag", etag);
  json(res, 200, drawingInfo(id, { ...(props ?? {}), etag, metadata: nameMetadata(name) }));
}

async function deleteDrawing({ res, workspaces, logger, user }, id) {
  if (!(await workspaces.deleteDrawing(user.id, id, logger))) return notFound(res);
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
}

// A move only rewrites the workspaces index: the drawing's content, name,
// ETag and Last-Modified stay unchanged.
async function moveDrawing(ctx, id) {
  const { res, workspaces, user } = ctx;
  const parsed = await readJson(ctx, '{"workspaceId": "..." | null}');
  if (!("workspaceId" in parsed)) throw new BadRequest('Body must be JSON: {"workspaceId": "..." | null}');
  const workspaceId = parseWorkspaceId(parsed.workspaceId);
  const { failed } = await workspaces.move(user.id, [id], workspaceId);
  if (failed.length) throw new HttpError(failed[0].status, failed[0].error);
  json(res, 200, { id, workspaceId });
}

async function moveDrawings(ctx) {
  const { res, workspaces, user } = ctx;
  const parsed = await readJson(ctx, '{"ids": [...], "workspaceId": "..." | null}');
  const { ids } = parsed;
  if (!Array.isArray(ids) || ids.length === 0 || !("workspaceId" in parsed)) {
    throw new BadRequest('Body must be JSON: {"ids": [...], "workspaceId": "..." | null}');
  }
  if (ids.length > MAX_BULK_MOVE) throw new BadRequest(`At most ${MAX_BULK_MOVE} drawings per request`);
  if (!ids.every(isValidId)) throw new BadRequest("Invalid drawing id");
  const workspaceId = parseWorkspaceId(parsed.workspaceId);
  const { moved, failed } = await workspaces.move(user.id, [...new Set(ids)], workspaceId);
  json(res, 200, { workspaceId, moved, failed: failed.map(({ id, error }) => ({ id, error })) });
}

// --- per-user workspaces --------------------------------------------------------

async function listWorkspaces({ res, workspaces, user }) {
  json(res, 200, { workspaces: await workspaces.list(user.id) });
}

async function createWorkspace(ctx) {
  const parsed = await readJson(ctx, '{"name": "..."}');
  json(ctx.res, 201, await ctx.workspaces.create(ctx.user.id, parsed.name));
}

async function renameWorkspace(ctx, id) {
  const parsed = await readJson(ctx, '{"name": "..."}');
  json(ctx.res, 200, await ctx.workspaces.rename(ctx.user.id, id, parsed.name));
}

async function deleteWorkspace({ res, workspaces, logger, user, query }, id) {
  await workspaces.delete(user.id, id, query.get("drawings") ?? undefined, logger);
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
}

// --- helpers ------------------------------------------------------------------

class PayloadTooLarge extends Error {}
class ServerBusy extends Error {}
class BadRequest extends Error {}

/**
 * Buffers the request body (needed for conditional create + simple
 * semantics), enforcing the route's size limit and the global in-memory
 * upload budget. The body's bytes stay reserved (ctx.heldBytes) until the
 * route handler returns, because the buffer is held while it is validated and
 * written to storage.
 */
async function readBody(ctx) {
  const { req, limit, budget } = ctx;
  const rawLength = req.headers["content-length"];
  let hasDeclared = false;
  let declared = 0;
  if (rawLength !== undefined) {
    if (typeof rawLength !== "string" || !/^[ \t]*\d+[ \t]*$/.test(rawLength)) {
      req.resume();
      throw new BadRequest("Invalid Content-Length");
    }
    declared = Number(rawLength.trim());
    if (!Number.isSafeInteger(declared) || declared > limit) {
      req.resume();
      throw new PayloadTooLarge();
    }
    hasDeclared = true;
  }
  // Reserve the declared size, or the route maximum for chunked uploads.
  const reserve = hasDeclared ? declared : limit;
  if (!budget.tryAcquire(reserve)) {
    req.resume();
    throw new ServerBusy();
  }
  let body;
  try {
    body = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on("data", (chunk) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > limit || size > reserve) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => (tooLarge ? reject(new PayloadTooLarge()) : resolve(Buffer.concat(chunks, size))));
      req.on("error", reject);
      req.on("close", () => { if (!req.complete) reject(new Error("request aborted")); });
    });
  } catch (err) {
    budget.release(reserve);
    throw err;
  }
  // Keep only what was actually received (chunked uploads reserved the max).
  budget.release(reserve - body.length);
  ctx.heldBytes += body.length;
  return body;
}

async function trySendBlob({ res, store }, name, cacheControl = "private, max-age=300") {
  const blob = await store.openRead(name);
  if (!blob) return false;
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": blob.length,
    "Cache-Control": cacheControl,
  });
  await pipeline(blob.stream, res);
  return true;
}

async function sendBlob(ctx, name, cacheControl) {
  if (!(await trySendBlob(ctx, name, cacheControl))) notFound(ctx.res);
}

function notFound(res) {
  json(res, 404, { error: "Not Found" });
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}
