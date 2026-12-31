// Cloud-synced Excalidraw shape library adapter (`LibraryPersistenceAdapter`)
// backed by /api/v2/me/library with local IndexedDB caching, cross-tab Web Lock
// serialization, transparent 412 delta merging, user-switch protection, and
// safe sign-out cleanup.

import { URL_HASH_KEYS, URL_QUERY_KEYS } from "@excalidraw/common";
import { useEffect } from "react";

import type {
  LibraryAdatapterSource,
  LibraryPersistedData,
  LibraryPersistenceAdapter,
} from "@excalidraw/excalidraw/data/library";
import type {
  ExcalidrawImperativeAPI,
  LibraryItems,
  LibraryItems_anyVersion,
} from "@excalidraw/excalidraw/types";

import { CloudDrawingsError, getCurrentUser } from "../../data/cloudDrawings";
import {
  accumulateLibraryDelta,
  areLibrariesSemanticallyEqual,
  bumpLibraryRevision,
  CloudLibraryError,
  computeLibraryDelta,
  defaultLibrarySyncMeta,
  doesPendingKeepaliveMatch,
  emptyLibraryDelta,
  getCloudLibrary,
  isEmptyLibraryDelta,
  LEGACY_LOCAL_STORAGE_LIBRARY_KEY,
  LIBRARY_REVISION_STORAGE_KEY,
  LIBRARY_SYNC_META_KEY,
  loadLibrarySyncMeta,
  mergeCloudAndLocalLibrary,
  prepareLibraryKeepalivePayload,
  putCloudLibrary,
  readLibraryRevision,
  saveLibrarySyncMeta,
  serializeCloudLibrary,
} from "../../data/cloudLibrary";
import { LibraryIndexedDBAdapter } from "../../data/LocalData";

import type { LibraryDelta, LibrarySyncMeta } from "../../data/cloudLibrary";

const FLUSH_DEBOUNCE_MS = 400;
const RETRY_BACKOFF_MS = 15_000;
const VISIBILITY_CHECK_THROTTLE_MS = 30_000;
const MAX_CONFLICT_RETRIES = 3;
const WEB_LOCK_NAME = "excalidraw-azure-library-sync";

const isAddLibraryUrl = () => {
  if (typeof window === "undefined") {
    return false;
  }
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (hash.has(URL_HASH_KEYS.addLibrary)) {
    return true;
  }
  const query = new URLSearchParams(window.location.search);
  return query.has(URL_QUERY_KEYS.addLibrary);
};

// Module-level state (matches upstream `useHandleLibrary`, which runs outside
// component lifecycle).
let editorAPI: ExcalidrawImperativeAPI | null = null;
let signedOut = false;
let verifiedUserId: string | null = null;
let needsInitialReconcile = false;
let initialLoadPromise: Promise<LibraryItems> | null = null;
let pendingUrlImport = isAddLibraryUrl();
let lastBaseItems: LibraryItems = [];
let flushTimer: number | null = null;
let retryTimer: number | null = null;
let inFlightFlush: Promise<boolean> | null = null;
let reflushRequested = false;
let reflushKeepalive = false;
let nonRetryableError = false;
let lastKnownRevision: string | null = readLibraryRevision();
let lastVisibilityCheckAt = 0;
let lastToastKey = "";
let lastToastAt = 0;

const showToastOnce = (key: string, message: string, duration = 6000) => {
  if (!editorAPI) {
    return;
  }
  const now = Date.now();
  if (key === lastToastKey && now - lastToastAt < 60_000) {
    return;
  }
  lastToastKey = key;
  lastToastAt = now;
  editorAPI.setToast({ message, duration, closable: true });
};

const clearToastThrottle = () => {
  lastToastKey = "";
  lastToastAt = 0;
};

const clearTimers = () => {
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
};

const readIdbItems = async (): Promise<LibraryItems> => {
  try {
    const data = await LibraryIndexedDBAdapter.load();
    return Array.isArray(data?.libraryItems) ? data!.libraryItems : [];
  } catch {
    return [];
  }
};

const writeIdbItems = async (libraryItems: LibraryItems): Promise<void> => {
  try {
    await LibraryIndexedDBAdapter.save({ libraryItems });
  } catch {}
};

const wipeLocalStorageAndIdb = async () => {
  try {
    localStorage.removeItem(LIBRARY_SYNC_META_KEY);
    localStorage.removeItem(LIBRARY_REVISION_STORAGE_KEY);
    localStorage.removeItem(LEGACY_LOCAL_STORAGE_LIBRARY_KEY);
  } catch {}
  lastKnownRevision = null;
  lastBaseItems = [];
  await writeIdbItems([]);
};

const pushToEditor = async (libraryItems: LibraryItems) => {
  if (!editorAPI || signedOut) {
    return;
  }
  // Because `load({ source: "save" })` always reads IDB (which we just wrote),
  // the resulting `save()` computes an empty delta and becomes a clean no-op
  // without needing a race-prone `suppressSave` flag.
  lastBaseItems = libraryItems;
  try {
    await editorAPI.updateLibrary({ libraryItems, merge: false });
  } catch {}
};

const withCrossTabLock = async <T>(
  bypassLock: boolean,
  fn: () => Promise<T>,
): Promise<T> => {
  if (
    bypassLock ||
    typeof navigator === "undefined" ||
    !("locks" in navigator) ||
    !navigator.locks?.request
  ) {
    return fn();
  }
  return navigator.locks.request(WEB_LOCK_NAME, fn);
};

const scheduleRetry = () => {
  if (signedOut || nonRetryableError || retryTimer !== null) {
    return;
  }
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    if (!signedOut && !nonRetryableError) {
      if (needsInitialReconcile) {
        void reconcileCloudLibrary();
      } else {
        void flushCloudLibraryNow();
      }
    }
  }, RETRY_BACKOFF_MS);
};

const scheduleFlush = () => {
  if (signedOut || nonRetryableError) {
    return;
  }
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
  }
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    void flushCloudLibraryNow();
  }, FLUSH_DEBOUNCE_MS);
};

const reconcileOnStartup = async (): Promise<LibraryItems> => {
  if (signedOut) {
    return [];
  }
  let userId: string;
  try {
    const user = await getCurrentUser();
    userId = user.id;
  } catch (err) {
    if (signedOut) {
      return [];
    }
    // Never expose previous local IDB shapes to an unauthenticated/expired
    // session on a shared browser.
    if (err instanceof CloudDrawingsError && err.isSignedOut) {
      needsInitialReconcile = true;
      lastBaseItems = [];
      return [];
    }
    // Offline/5xx: show local IDB read-only and block cloud uploads until
    // `getCurrentUser()` succeeds on reconnect/focus.
    needsInitialReconcile = true;
    const local = await readIdbItems();
    lastBaseItems = local;
    return local;
  }
  if (signedOut) {
    return [];
  }
  verifiedUserId = userId;

  let meta = loadLibrarySyncMeta();
  if (meta?.userId && meta.userId !== userId) {
    // Shared browser switched Entra accounts: wipe previous user's shapes
    // (including legacy localStorage migration key) before reading anything.
    await wipeLocalStorageAndIdb();
    if (signedOut) {
      return [];
    }
    meta = null;
  }

  let localItems = await readIdbItems();
  if (signedOut) {
    return [];
  }
  let remote;
  try {
    remote = await getCloudLibrary();
  } catch {
    if (signedOut) {
      return [];
    }
    // Persist verified userId immediately so a subsequent user switch on this
    // browser wipes local shapes even if the user edited offline, while
    // preserving `initialized: false` so a failed first GET never drops local
    // shapes on retry.
    const latestOnErr = loadLibrarySyncMeta();
    const baseMeta =
      latestOnErr && latestOnErr.userId === userId
        ? latestOnErr
        : meta ?? defaultLibrarySyncMeta(userId);
    saveLibrarySyncMeta({
      ...baseMeta,
      userId,
      initialized: Boolean(baseMeta.initialized),
    });
    needsInitialReconcile = true;
    lastBaseItems = localItems;
    return localItems;
  }
  if (signedOut) {
    return [];
  }

  // Commit phase under cross-tab Web Lock, re-reading latest meta + IDB so
  // concurrent sibling-tab edits made while `getCloudLibrary()` was in flight
  // are never overwritten.
  return withCrossTabLock(false, async () => {
    if (signedOut) {
      return [];
    }
    needsInitialReconcile = false;
    meta = loadLibrarySyncMeta();
    if (meta?.userId && meta.userId !== userId) {
      await wipeLocalStorageAndIdb();
      if (signedOut) {
        return [];
      }
      meta = null;
    }
    localItems = await readIdbItems();
    if (signedOut) {
      return [];
    }

    // Reconcile any unacknowledged `keepalive: true` unload PUT before deciding
    // whether local deltas should be replayed.
    if (
      meta?.pendingKeepalive &&
      remote &&
      doesPendingKeepaliveMatch(meta.pendingKeepalive, remote)
    ) {
      const cleanMeta: LibrarySyncMeta = {
        userId,
        initialized: true,
        etag: remote.etag,
        dirty: false,
        seq: meta.seq,
        addedOrUpdatedIds: [],
        deletedIds: [],
        pendingKeepalive: null,
      };
      saveLibrarySyncMeta(cleanMeta);
      await writeIdbItems(remote.libraryItems);
      lastBaseItems = remote.libraryItems;
      clearToastThrottle();
      return remote.libraryItems;
    }

    // First sync for this user on this browser (never reconciled cleanly yet).
    if (!meta || meta.userId !== userId || !meta.initialized) {
      const remoteItems = remote?.libraryItems ?? [];
      const merged = mergeCloudAndLocalLibrary(
        remoteItems,
        localItems,
        emptyLibraryDelta(),
        { firstSync: true },
      );
      const contributedIds = computeLibraryDelta(
        remoteItems,
        merged,
      ).addedOrUpdatedIds;
      const needsUpload =
        contributedIds.length > 0 &&
        (remote === null ||
          !areLibrariesSemanticallyEqual(merged, remoteItems));
      const nextMeta: LibrarySyncMeta = {
        userId,
        initialized: true,
        etag: remote?.etag ?? null,
        dirty: needsUpload,
        seq: meta?.seq ?? 0,
        addedOrUpdatedIds: needsUpload ? contributedIds : [],
        deletedIds: [],
        pendingKeepalive: null,
      };
      saveLibrarySyncMeta(nextMeta);
      await writeIdbItems(merged);
      lastBaseItems = merged;
      if (needsUpload && !signedOut) {
        window.setTimeout(() => void flushCloudLibraryNow(), 0);
      }
      return merged;
    }

    // Previously synced with no local unsaved changes: remote is authoritative
    // so deletions made on another browser never resurrect.
    if (!meta.dirty) {
      const remoteItems = remote?.libraryItems ?? [];
      const nextMeta: LibrarySyncMeta = {
        userId,
        initialized: true,
        etag: remote?.etag ?? null,
        dirty: false,
        seq: meta.seq,
        addedOrUpdatedIds: [],
        deletedIds: [],
        pendingKeepalive: null,
      };
      saveLibrarySyncMeta(nextMeta);
      await writeIdbItems(remoteItems);
      lastBaseItems = remoteItems;
      return remoteItems;
    }

    // Previously synced WITH unsaved local delta (offline/crash/reload): merge.
    const remoteItems = remote?.libraryItems ?? [];
    const isFirstCreate = meta.etag === null;
    const merged = mergeCloudAndLocalLibrary(remoteItems, localItems, meta, {
      firstSync: isFirstCreate,
    });
    const semanticallySame =
      remote !== null && areLibrariesSemanticallyEqual(merged, remoteItems);
    const nextMeta: LibrarySyncMeta = {
      userId,
      initialized: true,
      etag: remote?.etag ?? null,
      dirty: !semanticallySame,
      seq: meta.seq,
      addedOrUpdatedIds: semanticallySame ? [] : meta.addedOrUpdatedIds,
      deletedIds: semanticallySame ? [] : meta.deletedIds,
      pendingKeepalive: null,
    };
    saveLibrarySyncMeta(nextMeta);
    await writeIdbItems(merged);
    lastBaseItems = merged;
    if (!semanticallySame && !signedOut) {
      window.setTimeout(() => void flushCloudLibraryNow(), 0);
    }
    return merged;
  });
};

const runFlushOnce = async ({
  keepalive = false,
}: {
  keepalive?: boolean;
}): Promise<boolean> => {
  if (signedOut || verifiedUserId === null) {
    return false;
  }
  if (needsInitialReconcile) {
    await reconcileCloudLibrary();
    if (needsInitialReconcile) {
      return false;
    }
  }

  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    if (signedOut) {
      return false;
    }
    const meta = loadLibrarySyncMeta();
    if (!meta || !meta.dirty || meta.userId !== verifiedUserId) {
      return true;
    }
    let items = await readIdbItems();
    const startSeq = meta.seq;
    const uploadedDelta: LibraryDelta = {
      addedOrUpdatedIds: [...meta.addedOrUpdatedIds],
      deletedIds: [...meta.deletedIds],
    };
    const concurrency =
      meta.etag !== null ? { etag: meta.etag } : { ifNoneMatch: "*" as const };
    const serialized = serializeCloudLibrary(items);
    const keepalivePayload =
      keepalive && attempt === 0
        ? prepareLibraryKeepalivePayload(serialized)
        : null;
    if (keepalivePayload) {
      saveLibrarySyncMeta({
        ...meta,
        pendingKeepalive: {
          baseEtag: meta.etag,
          byteLength: keepalivePayload.byteLength,
          hash: keepalivePayload.hash,
        },
      });
    }

    try {
      const result = await putCloudLibrary(items, concurrency, {
        keepalive: keepalivePayload !== null,
        keepalivePayload: keepalivePayload ?? undefined,
        serialized,
      });
      if (signedOut) {
        return false;
      }
      nonRetryableError = false;
      clearToastThrottle();
      const latest = loadLibrarySyncMeta();
      if (latest && latest.userId === verifiedUserId) {
        if (latest.seq === startSeq) {
          saveLibrarySyncMeta({
            ...latest,
            initialized: true,
            etag: result.etag,
            dirty: false,
            addedOrUpdatedIds: [],
            deletedIds: [],
            pendingKeepalive: null,
          });
        } else {
          // Another local edit landed while this PUT was in flight: keep
          // `dirty: true` and schedule a follow-up flush with the new ETag.
          saveLibrarySyncMeta({
            ...latest,
            initialized: true,
            etag: result.etag,
            dirty: true,
            pendingKeepalive: null,
          });
          reflushRequested = true;
        }
      }
      lastKnownRevision = bumpLibraryRevision();
      return true;
    } catch (err) {
      if (signedOut) {
        return false;
      }
      if (err instanceof CloudLibraryError && err.isConflict) {
        // Transparent 412 conflict resolution: fetch remote, merge using
        // accumulated delta (or firstSync union if etag was null), retry.
        let remote;
        try {
          remote = await getCloudLibrary();
        } catch (fetchErr) {
          if (signedOut) {
            return false;
          }
          showToastOnce(
            "offline",
            `Could not sync your shape library: ${
              fetchErr instanceof Error ? fetchErr.message : String(fetchErr)
            }`,
          );
          scheduleRetry();
          return false;
        }
        if (signedOut) {
          return false;
        }
        const remoteItems = remote?.libraryItems ?? [];
        items = await readIdbItems();
        if (signedOut) {
          return false;
        }
        // Re-read latestMeta immediately before writing so edits made while
        // `getCloudLibrary()` / `readIdbItems()` were in flight are retained.
        const latestMeta = loadLibrarySyncMeta() ?? meta;
        const mergeDelta = accumulateLibraryDelta(uploadedDelta, {
          addedOrUpdatedIds: latestMeta.addedOrUpdatedIds,
          deletedIds: latestMeta.deletedIds,
        });
        const merged = mergeCloudAndLocalLibrary(
          remoteItems,
          items,
          mergeDelta,
          { firstSync: meta.etag === null },
        );
        await writeIdbItems(merged);
        if (signedOut) {
          return false;
        }
        lastBaseItems = merged;
        if (
          remote !== null &&
          areLibrariesSemanticallyEqual(merged, remoteItems)
        ) {
          saveLibrarySyncMeta({
            ...latestMeta,
            userId: verifiedUserId,
            initialized: true,
            etag: remote.etag,
            dirty: latestMeta.seq !== startSeq,
            addedOrUpdatedIds:
              latestMeta.seq !== startSeq ? latestMeta.addedOrUpdatedIds : [],
            deletedIds:
              latestMeta.seq !== startSeq ? latestMeta.deletedIds : [],
            pendingKeepalive: null,
          });
          lastKnownRevision = bumpLibraryRevision();
          await pushToEditor(merged);
          return true;
        }
        saveLibrarySyncMeta({
          ...latestMeta,
          userId: verifiedUserId,
          initialized: true,
          etag: remote?.etag ?? null,
          dirty: true,
          addedOrUpdatedIds: mergeDelta.addedOrUpdatedIds,
          deletedIds: mergeDelta.deletedIds,
          pendingKeepalive: null,
        });
        await pushToEditor(merged);
        continue;
      }

      if (
        keepalivePayload &&
        err instanceof CloudLibraryError &&
        err.status > 0
      ) {
        const latest = loadLibrarySyncMeta();
        if (latest) {
          saveLibrarySyncMeta({ ...latest, pendingKeepalive: null });
        }
      }
      if (
        err instanceof CloudLibraryError &&
        (err.isTooLarge || err.isBadRequest)
      ) {
        nonRetryableError = true;
        showToastOnce(
          err.isTooLarge ? "too-large" : "bad-request",
          err.message,
          8000,
        );
        return false;
      }
      if (err instanceof CloudLibraryError && err.isSignedOut) {
        nonRetryableError = true;
        showToastOnce("signed-out", err.message, 8000);
        return false;
      }

      // Network / offline / 5xx: preserve dirty delta and retry later.
      showToastOnce(
        "sync-error",
        `Shape library saved locally; cloud sync will retry automatically (${
          err instanceof Error ? err.message : String(err)
        }).`,
      );
      scheduleRetry();
      return false;
    }
  }

  showToastOnce(
    "conflict-exhausted",
    "Shape library changed repeatedly in another tab. Will retry syncing shortly.",
  );
  scheduleRetry();
  return false;
};

export const flushCloudLibraryNow = async ({
  keepalive = false,
}: { keepalive?: boolean } = {}): Promise<boolean> => {
  if (signedOut) {
    return false;
  }
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (inFlightFlush) {
    reflushRequested = true;
    if (keepalive) {
      reflushKeepalive = true;
    }
    return inFlightFlush;
  }
  const run = withCrossTabLock(keepalive, () =>
    runFlushOnce({ keepalive }),
  ).finally(() => {
    if (inFlightFlush === run) {
      inFlightFlush = null;
    }
    if (reflushRequested && !signedOut && !nonRetryableError) {
      reflushRequested = false;
      const nextKeepalive = reflushKeepalive;
      reflushKeepalive = false;
      void flushCloudLibraryNow({ keepalive: nextKeepalive });
    }
  });
  inFlightFlush = run;
  return run;
};

export const reconcileCloudLibrary = async (): Promise<void> => {
  if (signedOut) {
    return;
  }
  const merged = await reconcileOnStartup();
  if (!needsInitialReconcile) {
    await pushToEditor(merged);
  }
};

export const checkRemoteLibraryIfVisible = async (): Promise<void> => {
  if (signedOut || verifiedUserId === null || document.hidden) {
    return;
  }
  const now = Date.now();
  if (now - lastVisibilityCheckAt < VISIBILITY_CHECK_THROTTLE_MS) {
    return;
  }
  lastVisibilityCheckAt = now;
  if (needsInitialReconcile) {
    await reconcileCloudLibrary();
    return;
  }
  const meta = loadLibrarySyncMeta();
  if (!meta || meta.dirty || meta.userId !== verifiedUserId) {
    return;
  }
  try {
    const remote = await getCloudLibrary();
    if (signedOut) {
      return;
    }
    const remoteEtag = remote?.etag ?? null;
    if (remoteEtag === meta.etag) {
      return;
    }
    const items = remote?.libraryItems ?? [];
    await withCrossTabLock(false, async () => {
      if (signedOut) {
        return;
      }
      const latest = loadLibrarySyncMeta();
      if (
        !latest ||
        latest.dirty ||
        latest.userId !== verifiedUserId ||
        latest.etag === remoteEtag
      ) {
        return;
      }
      saveLibrarySyncMeta({
        ...latest,
        initialized: true,
        etag: remoteEtag,
        pendingKeepalive: null,
      });
      await writeIdbItems(items);
      if (signedOut) {
        return;
      }
      lastKnownRevision = bumpLibraryRevision();
      await pushToEditor(items);
    });
  } catch {}
};

export const hasPendingLibraryChanges = (): boolean => {
  const meta = loadLibrarySyncMeta();
  return Boolean(meta?.dirty);
};

export const clearLocalLibraryOnSignOut = async (
  api?: ExcalidrawImperativeAPI | null,
): Promise<void> => {
  // Terminal gate: never allow logout reset to emit a cloud DELETE/empty PUT.
  signedOut = true;
  clearTimers();
  reflushRequested = false;
  await wipeLocalStorageAndIdb();
  const target = api ?? editorAPI;
  if (target) {
    try {
      await target.updateLibrary({ libraryItems: [], merge: false });
    } catch {}
  }
};

export const CloudLibraryAdapter: LibraryPersistenceAdapter = {
  async load({
    source,
  }: {
    source: LibraryAdatapterSource;
  }): Promise<{ libraryItems: LibraryItems_anyVersion } | null> {
    if (signedOut) {
      return { libraryItems: [] };
    }
    if (source === "load") {
      if (!initialLoadPromise) {
        initialLoadPromise = reconcileOnStartup();
      }
      const items = await initialLoadPromise;
      return { libraryItems: items };
    }
    // `source === "save"`: wait for initial user-switch/cloud check, then
    // always read fresh local IDB so sibling-tab writes are never clobbered
    // and AdapterTransaction.queue never blocks on network latency.
    if (initialLoadPromise) {
      await initialLoadPromise;
    }
    const items = await readIdbItems();
    lastBaseItems = items;
    return { libraryItems: items };
  },

  async save(libraryData: LibraryPersistedData): Promise<void> {
    if (signedOut) {
      return;
    }
    if (initialLoadPromise) {
      await initialLoadPromise;
    }
    if (signedOut) {
      return;
    }
    const nextItems = libraryData.libraryItems ?? [];
    const delta = computeLibraryDelta(lastBaseItems, nextItems);
    if (isEmptyLibraryDelta(delta)) {
      lastBaseItems = nextItems;
      return;
    }
    await writeIdbItems(nextItems);
    lastBaseItems = nextItems;

    const current =
      loadLibrarySyncMeta() ?? defaultLibrarySyncMeta(verifiedUserId);
    const mergedDelta = accumulateLibraryDelta(current, delta);
    nonRetryableError = false;
    saveLibrarySyncMeta({
      ...current,
      userId: verifiedUserId ?? current.userId,
      dirty: true,
      seq: current.seq + 1,
      addedOrUpdatedIds: mergedDelta.addedOrUpdatedIds,
      deletedIds: mergedDelta.deletedIds,
      pendingKeepalive: null,
    });

    if (pendingUrlImport) {
      pendingUrlImport = false;
      void flushCloudLibraryNow();
    } else {
      scheduleFlush();
    }
  },
};

export const useCloudLibrarySync = (excalidrawAPI: ExcalidrawImperativeAPI) => {
  useEffect(() => {
    editorAPI = excalidrawAPI;
    return () => {
      if (editorAPI === excalidrawAPI) {
        editorAPI = null;
      }
    };
  }, [excalidrawAPI]);

  useEffect(() => {
    const onHashChange = () => {
      if (isAddLibraryUrl()) {
        pendingUrlImport = true;
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LIBRARY_REVISION_STORAGE_KEY || signedOut) {
        return;
      }
      if (event.newValue && event.newValue === lastKnownRevision) {
        return;
      }
      lastKnownRevision = event.newValue;
      void (async () => {
        if (initialLoadPromise) {
          await initialLoadPromise;
        }
        if (signedOut) {
          return;
        }
        const items = await readIdbItems();
        if (signedOut) {
          return;
        }
        await pushToEditor(items);
      })();
    };
    const onVisibility = () => {
      if (document.hidden) {
        if (flushTimer !== null || hasPendingLibraryChanges()) {
          void flushCloudLibraryNow({ keepalive: true });
        }
      } else {
        void checkRemoteLibraryIfVisible();
      }
    };
    const onPageHide = () => {
      if (flushTimer !== null || hasPendingLibraryChanges()) {
        void flushCloudLibraryNow({ keepalive: true });
      }
    };
    const onOnline = () => {
      if (signedOut || nonRetryableError) {
        return;
      }
      if (needsInitialReconcile) {
        void reconcileCloudLibrary();
      } else if (hasPendingLibraryChanges()) {
        void flushCloudLibraryNow();
      }
    };

    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", onOnline);
    };
  }, []);
};
