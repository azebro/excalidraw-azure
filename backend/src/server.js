import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createApiHandler, UploadBudget } from "./api.js";
import { attachCollab } from "./collab.js";
import { createAzureBlobStore, createMemoryStore } from "./blobStore.js";

const MiB = 1024 * 1024;

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 3002),
    storageMode: env.STORAGE_MODE ?? "azure", // "azure" | "memory"
    accountUrl: env.AZURE_STORAGE_ACCOUNT_URL,
    connectionString: env.AZURE_STORAGE_CONNECTION_STRING,
    containerName: env.AZURE_STORAGE_CONTAINER ?? "excalidraw",
    clientId: env.AZURE_CLIENT_ID,
    // Scenes/rooms are compressed + encrypted JSON (images are uploaded
    // separately). The frontend caps a single image at ~4 MiB.
    sceneLimitBytes: Number(env.SCENE_LIMIT_BYTES ?? 20 * MiB),
    fileLimitBytes: Number(env.FILE_LIMIT_BYTES ?? 5 * MiB),
    // "My drawings" are plain scene JSON with images inlined as data URLs.
    drawingLimitBytes: Number(env.DRAWING_LIMIT_BYTES ?? 32 * MiB),
    // Per-user Excalidraw shape library (plain JSON).
    libraryLimitBytes: Number(env.LIBRARY_LIMIT_BYTES ?? 10 * MiB),
    // Optional per-drawing raster thumbnail (PNG or WebP).
    thumbnailLimitBytes: Number(env.THUMBNAIL_LIMIT_BYTES ?? 256 * 1024),
    // Total request bytes buffered at once across all uploads.
    uploadBudgetBytes: Number(env.UPLOAD_BUDGET_BYTES ?? 64 * MiB),
    wsMaxMessageBytes: Number(env.WS_MAX_MESSAGE_BYTES ?? 5 * MiB),
    // Storage init is retried (RBAC propagation after a fresh deploy can
    // take a few minutes) before giving up.
    initTimeoutMs: Number(env.STORAGE_INIT_TIMEOUT_MS ?? 5 * 60 * 1000),
    // Local development only: user id to assume when Easy Auth headers are
    // absent. Never set this in Azure.
    devUserId: env.DEV_USER_ID || undefined,
  };
}

async function initWithRetry(store, opts, { timeoutMs, logger }) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1, delay = 1000; ; attempt++, delay = Math.min(delay * 2, 30000)) {
    try {
      await store.init(opts);
      return;
    } catch (err) {
      const msg = err?.message ?? String(err);
      if (Date.now() + delay > deadline) throw new Error(`storage init failed after ${attempt} attempts: ${msg}`);
      logger.warn(`[startup] storage not ready (attempt ${attempt}): ${msg} - retrying in ${delay / 1000}s`);
      await sleep(delay);
    }
  }
}

export async function startServer(config, { store: injectedStore, logger = console } = {}) {
  const store =
    injectedStore ??
    (config.storageMode === "memory"
      ? createMemoryStore()
      : createAzureBlobStore(config));

  // Only create the container ourselves for local/Azurite (connection
  // string) setups; in Azure it is provisioned by Bicep.
  await initWithRetry(store, { createContainer: Boolean(config.connectionString) }, {
    timeoutMs: config.initTimeoutMs,
    logger,
  });

  const api = createApiHandler({
    store,
    limits: {
      scene: config.sceneLimitBytes,
      file: config.fileLimitBytes,
      drawing: config.drawingLimitBytes,
      library: config.libraryLimitBytes,
      thumbnail: config.thumbnailLimitBytes,
    },
    budget: new UploadBudget(config.uploadBudgetBytes),
    logger,
    devUserId: config.devUserId,
  });
  if (config.devUserId) {
    logger.warn(`[startup] DEV_USER_ID is set: unauthenticated requests act as user "${config.devUserId}" (local development only)`);
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    res.on("finish", () => {
      if (req.url?.startsWith("/api/")) {
        logger.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
      }
    });
    if (await api(req, res)) return;
    if (req.method === "GET" && (req.url === "/" || req.url === "/healthz")) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("ok");
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  const io = attachCollab(server, { maxMessageBytes: config.wsMaxMessageBytes, logger });

  await new Promise((resolve) => server.listen(config.port, resolve));
  logger.log(`excalidraw backend listening on :${server.address().port} (store: ${store.kind})`);

  return {
    server,
    io,
    port: server.address().port,
    async close() {
      // io.close() also closes the underlying HTTP server.
      await new Promise((resolve) => io.close(() => resolve()));
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await startServer(loadConfig()).catch((err) => {
    console.error("Failed to start:", err?.message ?? err);
    process.exit(1);
  });
  const shutdown = async (signal) => {
    console.log(`${signal} received, shutting down`);
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
