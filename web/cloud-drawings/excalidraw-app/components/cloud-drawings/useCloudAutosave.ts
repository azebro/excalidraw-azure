import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { preventUnload } from "@excalidraw/common";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { useAtom, useSetAtom } from "../../app-jotai";
import {
  ACTIVE_CLOUD_DRAWING_STORAGE_KEY,
  clearPendingKeepaliveIf,
  CloudDrawingsError,
  createCloudDrawing,
  createWorkspace,
  deleteCloudDrawing,
  deleteWorkspace,
  duplicateCloudDrawing,
  fetchDrawingThumbnail,
  getCloudDrawing,
  getCurrentUser,
  hashScenePayload,
  listCloudDrawings,
  listWorkspaces,
  loadActiveCloudDrawing,
  loadPendingKeepalive,
  LOGOUT_URL,
  moveCloudDrawing,
  moveCloudDrawings,
  normalizeEtag,
  prepareKeepalivePayload,
  renameCloudDrawing,
  renameWorkspace,
  restoreDrawingVersion,
  saveActiveCloudDrawing,
  savePendingKeepalive,
  updateCloudDrawing,
  uploadDrawingThumbnail,
  WORKSPACES_REVISION_STORAGE_KEY,
} from "../../data/cloudDrawings";

import {
  clearPreferencesLocalStorage,
  DEFAULT_RESET_APP_STATE,
} from "../../data/cloudPreferences";

import { prepareAppendedScene } from "./appendScene";
import {
  activeCloudDrawingAtom,
  AUTOSAVE_DEBOUNCE_MS,
  AUTOSAVE_MAX_WAIT_MS,
  currentUserAtom,
  DEFAULT_NAME,
  RETRY_MS,
  saveStateAtom,
  signingOutAtom,
  signOutActionAtom,
  workspacesAtom,
} from "./cloudDrawingsAtoms";
import {
  errorMessage,
  hasVisibleElements,
  sceneSignature,
} from "./cloudDrawingsHelpers";
import {
  clearLocalLibraryOnSignOut,
  flushCloudLibraryNow,
  hasPendingLibraryChanges,
} from "./cloudLibraryAdapter";
import { ThumbnailCache, ThumbnailUploadScheduler } from "./thumbnailCache";
import { generateThumbnailBlob } from "./thumbnailGenerator";

import type { CloudPreferencesBridge } from "./useCloudPreferences";
import type { ThumbnailSnapshot } from "./thumbnailGenerator";
import type {
  ActiveCloudDrawing,
  CloudDrawingInfo,
  MoveResult,
  Workspace,
} from "../../data/cloudDrawings";

// Captured at module load, before the app clears share/room links from the URL.
const initialHash = typeof window !== "undefined" ? window.location.hash : "";
const isSharedSceneHash = (hash: string) => /^#(room|json)=/.test(hash);

export const useCloudAutosave = ({
  excalidrawAPI,
  isCollaborating,
  preferences,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI;
  isCollaborating: boolean;
  preferences?: CloudPreferencesBridge;
}) => {
  const [active, setActiveState] = useAtom(activeCloudDrawingAtom);
  const [saveState, setSaveState] = useAtom(saveStateAtom);
  const [workspaces, setWorkspaces] = useAtom(workspacesAtom);
  const [currentUser, setCurrentUser] = useAtom(currentUserAtom);
  const [signingOut, setSigningOut] = useAtom(signingOutAtom);
  const setSignOutAction = useSetAtom(signOutActionAtom);
  const [pendingFileDrop, setPendingFileDrop] = useState<{
    blob: Blob;
    fileName: string;
    isLinked: boolean;
    linkedName: string | null;
    resolve: (proceedWithReplace: boolean) => void;
  } | null>(null);

  const pendingFileDropRef = useRef(pendingFileDrop);
  const fileDropBusyRef = useRef(false);
  const activeRef = useRef(active);
  const prevIdsRef = useRef<Set<string> | null>(null);
  // Set when another tab switched the linked drawing; this tab's canvas still
  // shows the old scene until the app syncs it from localStorage.
  const awaitingTabSyncRef = useRef(false);
  const suppressRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const firstPendingAtRef = useRef<number | null>(null);
  // In-flight save or rename of the linked drawing; others queue behind it.
  const savingRef = useRef<Promise<void> | null>(null);
  const resaveRef = useRef(false);
  const resaveKeepaliveRef = useRef(false);
  const blockedRef = useRef(false); // conflict / signed out: no autosave
  const signingOutRef = useRef(false);
  // Latest save of the linked drawing made by another tab (not yet adopted).
  const otherTabRef = useRef<ActiveCloudDrawing | null>(null);
  // Blobs this component loads itself (not "the user opened a file").
  const ownBlobsRef = useRef(new WeakSet<Blob>());
  // Result of this tab's latest successful save (even after detaching).
  const lastSavedRef = useRef<{
    id: string;
    etag: string;
    signature: string | null;
  } | null>(null);
  const thumbnailCacheRef = useRef<ThumbnailCache | null>(null);
  if (!thumbnailCacheRef.current) {
    thumbnailCacheRef.current = new ThumbnailCache({
      fetcher: fetchDrawingThumbnail,
    });
  }
  const thumbnailSchedulerRef =
    useRef<ThumbnailUploadScheduler<ThumbnailSnapshot> | null>(null);
  if (!thumbnailSchedulerRef.current) {
    thumbnailSchedulerRef.current =
      new ThumbnailUploadScheduler<ThumbnailSnapshot>({
        generate: generateThumbnailBlob,
        upload: uploadDrawingThumbnail,
        onUploaded: (drawingId, drawingEtag, blob, thumbEtag) => {
          thumbnailCacheRef.current?.seed(
            drawingId,
            drawingEtag,
            blob,
            thumbEtag,
          );
        },
      });
  }

  useEffect(() => {
    const cache = thumbnailCacheRef.current;
    const scheduler = thumbnailSchedulerRef.current;
    return () => {
      scheduler?.cancelAll();
      cache?.clear();
    };
  }, []);

  const invalidateThumbnail = useCallback((id: string) => {
    thumbnailSchedulerRef.current?.cancel(id);
    thumbnailCacheRef.current?.invalidate(id);
  }, []);

  const scheduleThumbnail = useCallback(
    (
      drawingId: string,
      drawingEtag: string,
      snapshot: ThumbnailSnapshot,
      immediate: boolean,
    ) => {
      if (!hasVisibleElements(snapshot.elements)) {
        return;
      }
      thumbnailSchedulerRef.current?.schedule(
        {
          drawingId,
          drawingEtag,
          snapshot: {
            elements: [...snapshot.elements],
            appState: {
              viewBackgroundColor: snapshot.appState.viewBackgroundColor,
              theme: snapshot.appState.theme,
            },
            files: { ...snapshot.files },
          },
        },
        { immediate },
      );
    },
    [],
  );

  const setActive = useCallback(
    (next: ActiveCloudDrawing | null, persist = true) => {
      activeRef.current = next;
      setActiveState(next);
      if (persist) {
        saveActiveCloudDrawing(next);
      }
    },
    [setActiveState],
  );

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    firstPendingAtRef.current = null;
  };

  const detach = useCallback(
    (message?: string) => {
      clearTimer();
      blockedRef.current = false;
      awaitingTabSyncRef.current = false;
      otherTabRef.current = null;
      if (activeRef.current) {
        clearPendingKeepaliveIf(activeRef.current.id);
      }
      setActive(null);
      setSaveState({ kind: "idle" });
      if (message) {
        excalidrawAPI.setToast({ message, duration: 6000, closable: true });
      }
    },
    [excalidrawAPI, setActive, setSaveState],
  );

  const refreshCurrentUser = useCallback(async () => {
    const user = await getCurrentUser();
    setCurrentUser(user);
    return user;
  }, [setCurrentUser]);

  const refreshWorkspaces = useCallback(async () => {
    const list = await listWorkspaces();
    setWorkspaces(list);
    return list;
  }, [setWorkspaces]);

  /**
   * Follows changes to the linked drawing made elsewhere: a move (other
   * browser), or its deletion (e.g. with its workspace). Skipped if the link
   * or its location changed while the list was loading: a drawing created
   * meanwhile can't be in that list yet, and an older list must not undo a
   * move made since.
   */
  const reconcileActive = useCallback(
    (
      drawings: CloudDrawingInfo[],
      before: Pick<ActiveCloudDrawing, "id" | "workspaceId"> | null,
    ) => {
      const linked = activeRef.current;
      if (
        !linked ||
        !before ||
        linked.id !== before.id ||
        linked.workspaceId !== before.workspaceId
      ) {
        return;
      }
      const found = drawings.find((d) => d.id === linked.id);
      if (!found) {
        detach(
          `"${linked.name}" no longer exists in My drawings, so the canvas is no longer saved to it.`,
        );
      } else if ((found.workspaceId ?? null) !== linked.workspaceId) {
        setActive({ ...linked, workspaceId: found.workspaceId ?? null });
      }
    },
    [detach, setActive],
  );

  const loadDrawings = useCallback(async () => {
    const linked = activeRef.current;
    const before = linked
      ? { id: linked.id, workspaceId: linked.workspaceId }
      : null;
    const drawings = await listCloudDrawings();
    reconcileActive(drawings, before);
    return drawings;
  }, [reconcileActive]);

  // Load current user and workspace names; a moved linked drawing shows its
  // new location after a reload.
  useEffect(() => {
    refreshCurrentUser().catch(() => undefined);
    refreshWorkspaces().catch(() => undefined);
    if (activeRef.current) {
      loadDrawings().catch(() => undefined);
    }
  }, [refreshCurrentUser, refreshWorkspaces, loadDrawings]);

  const currentScene = useCallback(() => {
    const elements = excalidrawAPI.getSceneElementsIncludingDeleted();
    const appState = excalidrawAPI.getAppState();
    const files = excalidrawAPI.getFiles();
    return {
      elements,
      appState,
      files,
      signature: sceneSignature(elements, appState, files),
    };
  }, [excalidrawAPI]);

  /** Makes the current canvas the saved baseline (nothing to autosave). */
  const markBaseline = useCallback(
    (drawing: Omit<ActiveCloudDrawing, "savedSignature">) => {
      const { elements, signature } = currentScene();
      prevIdsRef.current = new Set(elements.map((element) => element.id));
      awaitingTabSyncRef.current = false;
      blockedRef.current = false;
      otherTabRef.current = null;
      clearPendingKeepaliveIf(drawing.id);
      setActive({ ...drawing, savedSignature: signature });
      setSaveState({ kind: "saved", at: Date.now() });
    },
    [currentScene, setActive, setSaveState],
  );

  /**
   * Takes over another tab's save of the linked drawing when that's safe:
   * the canvas equals what it saved, or it only changed metadata (rename) of
   * the content this tab last saved. Returns true if nothing is left to save.
   */
  const adoptOtherTabSave = useCallback(
    (signature: string) => {
      const linked = activeRef.current;
      const other = otherTabRef.current;
      if (!linked || !other || other.id !== linked.id || savingRef.current) {
        return false;
      }
      const matchesCanvas = other.savedSignature === signature;
      const sameContent =
        other.savedSignature !== null &&
        other.savedSignature === linked.savedSignature;
      if (!matchesCanvas && !sameContent) {
        return false;
      }
      otherTabRef.current = null;
      setActive(
        {
          ...linked,
          name: other.name,
          etag: other.etag,
          savedSignature: other.savedSignature,
        },
        false,
      );
      if (matchesCanvas) {
        blockedRef.current = false;
        setSaveState({ kind: "saved", at: Date.now() });
      }
      return matchesCanvas;
    },
    [setActive, setSaveState],
  );

  const saveNow = useCallback(
    async (
      opts: { overwrite?: boolean; keepalive?: boolean } = {},
    ): Promise<void> => {
      clearTimer();
      if (savingRef.current) {
        resaveRef.current = true;
        if (opts.keepalive) {
          resaveKeepaliveRef.current = true;
        }
        return savingRef.current;
      }
      if (!activeRef.current || awaitingTabSyncRef.current) {
        return;
      }
      const { elements, appState, files, signature } = currentScene();
      if (!opts.overwrite && adoptOtherTabSave(signature)) {
        return;
      }
      const linked = activeRef.current;
      if (blockedRef.current && !opts.overwrite) {
        return;
      }
      if (signature === linked.savedSignature && !opts.overwrite) {
        setSaveState({ kind: "saved", at: Date.now() });
        return;
      }
      if (!hasVisibleElements(elements)) {
        // Never autosave an empty canvas over a drawing (e.g. after
        // "Reset the canvas"); the saved copy stays as it was.
        setSaveState({ kind: "empty" });
        return;
      }
      // This tab's own ETag: if another tab saved different content since,
      // the server answers 412 and the user resolves the conflict.
      const etag = opts.overwrite ? "*" : linked.etag;
      const json = serializeAsJSON(elements, appState, files, "local");
      const keepalivePayload =
        opts.keepalive && !opts.overwrite
          ? prepareKeepalivePayload(json)
          : null;
      const useKeepalive = keepalivePayload !== null;
      if (keepalivePayload) {
        savePendingKeepalive({
          id: linked.id,
          baseEtag: etag,
          signature,
          byteLength: keepalivePayload.byteLength,
          hash: keepalivePayload.hash,
        });
      }
      setSaveState({ kind: "saving" });
      const run = (async () => {
        try {
          const info = await updateCloudDrawing(linked.id, json, etag, {
            keepalive: useKeepalive,
            keepalivePayload: keepalivePayload ?? undefined,
          });
          // Any successful save advances the drawing past older keepalive marks.
          clearPendingKeepaliveIf(linked.id, useKeepalive ? etag : undefined);
          blockedRef.current = false;
          lastSavedRef.current = { id: linked.id, etag: info.etag, signature };
          const current = activeRef.current;
          if (current?.id === linked.id) {
            otherTabRef.current = null;
            setActive({
              ...current,
              name: info.name,
              etag: info.etag,
              savedSignature: signature,
            });
            setSaveState({ kind: "saved", at: Date.now() });
          }
          if (
            !opts.keepalive &&
            !signingOutRef.current &&
            (typeof document === "undefined" || !document.hidden)
          ) {
            scheduleThumbnail(
              linked.id,
              info.etag,
              { elements, appState, files },
              false,
            );
          }
        } catch (error) {
          if (error instanceof CloudDrawingsError) {
            // Clear only on a confirmed server response (412/404/etc.) for
            // this request; keep the marker on transient network errors so a
            // later reload can still reconcile a landed keepalive save.
            if (error.isNotFound) {
              clearPendingKeepaliveIf(linked.id);
            } else if (error.isConflict && useKeepalive) {
              clearPendingKeepaliveIf(linked.id, etag);
            } else if (useKeepalive && error.status > 0) {
              clearPendingKeepaliveIf(linked.id, etag);
            }
          }
          if (activeRef.current?.id !== linked.id) {
            return;
          }
          if (error instanceof CloudDrawingsError && error.isConflict) {
            blockedRef.current = true;
            setSaveState({ kind: "conflict", message: error.message });
          } else if (error instanceof CloudDrawingsError && error.isNotFound) {
            invalidateThumbnail(linked.id);
            detach(
              `"${linked.name}" was deleted from My drawings, so the canvas is no longer saved to it.`,
            );
          } else {
            // Only an expired sign-in stops autosave; network and server
            // errors keep retrying.
            const signedOut =
              error instanceof CloudDrawingsError && error.isSignedOut;
            blockedRef.current = signedOut;
            const retrying = signedOut ? "" : " Retrying automatically.";
            setSaveState({
              kind: "error",
              message: `${errorMessage(error)}${retrying}`,
            });
            if (!signedOut) {
              timerRef.current = window.setTimeout(() => saveNow(), RETRY_MS);
            }
          }
        } finally {
          savingRef.current = null;
          if (resaveRef.current) {
            resaveRef.current = false;
            const nextKeepalive = resaveKeepaliveRef.current;
            resaveKeepaliveRef.current = false;
            saveNow({ keepalive: nextKeepalive });
          }
        }
      })();
      savingRef.current = run;
      return run;
    },
    [
      adoptOtherTabSave,
      currentScene,
      detach,
      invalidateThumbnail,
      scheduleThumbnail,
      setActive,
      setSaveState,
    ],
  );

  /**
   * Before the canvas is replaced (or cleared on sign-out): saves pending
   * edits of the linked drawing and asks before discarding anything that is
   * not saved to My drawings.
   */
  const confirmLeavingCanvas = useCallback(
    async (reason: "leave" | "signout" = "leave") => {
      if (activeRef.current && !blockedRef.current) {
        await saveNow();
        // A queued re-save starts as soon as the previous one finishes.
        for (let i = 0; i < 5 && savingRef.current; i++) {
          await savingRef.current;
        }
      }
      const { elements, signature } = currentScene();
      if (!hasVisibleElements(elements) || awaitingTabSyncRef.current) {
        return true;
      }
      const linked = activeRef.current;
      if (!linked) {
        return window.confirm(
          reason === "signout"
            ? "The current canvas is not saved to My drawings and will be cleared. Sign out anyway?"
            : "The current canvas is not saved to My drawings and will be replaced. Continue?",
        );
      }
      if (signature === linked.savedSignature) {
        return true;
      }
      return window.confirm(
        reason === "signout"
          ? `Your latest changes to "${linked.name}" could not be saved to My drawings and will be lost. Sign out anyway?`
          : `Your latest changes to "${linked.name}" could not be saved to My drawings and will be lost. Continue anyway?\n\nCancel to keep them (for example with "Save copy").`,
      );
    },
    [currentScene, saveNow],
  );

  const scheduleSave = useCallback(() => {
    if (blockedRef.current) {
      return;
    }
    const now = Date.now();
    firstPendingAtRef.current ??= now;
    const wait = Math.max(
      0,
      Math.min(
        AUTOSAVE_DEBOUNCE_MS,
        firstPendingAtRef.current + AUTOSAVE_MAX_WAIT_MS - now,
      ),
    );
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      firstPendingAtRef.current = null;
      saveNow();
    }, wait);
    setSaveState((state) =>
      state.kind === "saving" ? state : { kind: "pending" },
    );
  }, [saveNow, setSaveState]);

  // Detach when the page was opened from a share or collaboration link.
  useEffect(() => {
    if (activeRef.current && isSharedSceneHash(initialHash)) {
      detach(
        `Opened a shared link, so the canvas is no longer saved to "${activeRef.current.name}".`,
      );
    }
    const onHashChange = () => {
      const linked = activeRef.current;
      if (!linked || !isSharedSceneHash(window.location.hash)) {
        return;
      }
      // The shared scene replaces the canvas shortly: snapshot it now, then
      // save that snapshot in the background (after any save in flight).
      const blocked = blockedRef.current || awaitingTabSyncRef.current;
      const { elements, appState, files, signature } = currentScene();
      const inFlight = savingRef.current;
      const lastBefore = lastSavedRef.current;
      const message = `Opened a shared link, so the canvas is no longer saved to "${linked.name}".`;
      const notSaved = `Your latest changes to "${linked.name}" could not be saved to My drawings.`;
      detach(message);
      if (!hasVisibleElements(elements)) {
        return;
      }
      void (async () => {
        await inFlight?.catch(() => undefined);
        const last = lastSavedRef.current;
        const fromInFlight =
          last && last !== lastBefore && last.id === linked.id ? last : null;
        if (signature === (fromInFlight?.signature ?? linked.savedSignature)) {
          return;
        }
        if (blocked) {
          excalidrawAPI.setToast({
            message: `${message} ${notSaved}`,
            duration: 8000,
            closable: true,
          });
          return;
        }
        try {
          await updateCloudDrawing(
            linked.id,
            serializeAsJSON(elements, appState, files, "local"),
            fromInFlight?.etag ?? linked.etag,
          );
        } catch {
          excalidrawAPI.setToast({
            message: `${message} ${notSaved}`,
            duration: 8000,
            closable: true,
          });
        }
      })();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [currentScene, detach, excalidrawAPI]);

  // Follow changes made by other tabs (they share the same local scene).
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === WORKSPACES_REVISION_STORAGE_KEY) {
        refreshWorkspaces().catch(() => undefined);
        return;
      }
      if (event.key !== ACTIVE_CLOUD_DRAWING_STORAGE_KEY) {
        return;
      }
      const stored = loadActiveCloudDrawing();
      const previous = activeRef.current;
      if (stored && previous && stored.id === previous.id) {
        // Another tab saved, renamed or moved this drawing. Keep this tab's
        // ETag unless taking over theirs can't overwrite anything.
        otherTabRef.current = stored;
        adoptOtherTabSave(currentScene().signature);
        const linked = activeRef.current;
        if (
          linked &&
          (linked.name !== stored.name ||
            linked.workspaceId !== stored.workspaceId)
        ) {
          setActive(
            { ...linked, name: stored.name, workspaceId: stored.workspaceId },
            false,
          );
        }
        return;
      }
      otherTabRef.current = null;
      clearTimer();
      awaitingTabSyncRef.current = !!stored;
      blockedRef.current = false;
      setSaveState(
        stored ? { kind: "saved", at: Date.now() } : { kind: "idle" },
      );
      setActive(stored, false);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [
    adoptOtherTabSave,
    currentScene,
    refreshWorkspaces,
    setActive,
    setSaveState,
  ]);

  // Before a scene file (Open, drag and drop) replaces the canvas: on a
  // non-empty canvas, prompt Append vs Replace; on an empty canvas, detach if
  // linked. Upstream awaits this via the hook in loadSceneOrLibraryFromBlob
  // (see app-integration.patch).
  useEffect(() => {
    const onFileLoaded = (event: Event) => {
      const { blob, waitUntil } = (
        event as CustomEvent<{
          blob: Blob;
          waitUntil: (leave: Promise<boolean>) => void;
        }>
      ).detail;
      if (ownBlobsRef.current.has(blob)) {
        return;
      }
      const linked = activeRef.current;
      const { elements } = currentScene();
      if (!hasVisibleElements(elements)) {
        if (!linked) {
          return;
        }
        waitUntil(
          Promise.resolve().then(() => {
            if (activeRef.current) {
              detach(
                `Opened a file, so the canvas is no longer saved to "${linked.name}". The saved copy is unchanged.`,
              );
            }
            preferences?.onBeforeProgrammaticSceneChange();
            window.requestAnimationFrame(() =>
              preferences?.onAfterSceneLoaded(),
            );
            return true;
          }),
        );
        return;
      }
      if (pendingFileDropRef.current || fileDropBusyRef.current) {
        waitUntil(Promise.resolve(false));
        return;
      }
      const fileName = blob instanceof File ? blob.name : "drawing.excalidraw";
      waitUntil(
        new Promise<boolean>((resolve) => {
          const next = {
            blob,
            fileName,
            isLinked: Boolean(linked),
            linkedName: linked?.name ?? null,
            resolve,
          };
          pendingFileDropRef.current = next;
          setPendingFileDrop(next);
        }),
      );
    };
    window.addEventListener("excalidraw-azure:scene-file-loaded", onFileLoaded);
    return () => {
      window.removeEventListener(
        "excalidraw-azure:scene-file-loaded",
        onFileLoaded,
      );
      if (pendingFileDropRef.current) {
        pendingFileDropRef.current.resolve(false);
        pendingFileDropRef.current = null;
      }
    };
  }, [currentScene, detach, preferences]);

  const handleFileDropCancel = useCallback(() => {
    const current = pendingFileDropRef.current;
    pendingFileDropRef.current = null;
    setPendingFileDrop(null);
    current?.resolve(false);
  }, []);

  const handleFileDropReplace = useCallback(async () => {
    const current = pendingFileDropRef.current;
    pendingFileDropRef.current = null;
    setPendingFileDrop(null);
    if (!current) {
      return;
    }
    const linked = activeRef.current;
    if (!linked) {
      // Unsaved-canvas warning is already shown in FileDropActionDialog.
      preferences?.onBeforeProgrammaticSceneChange();
      window.requestAnimationFrame(() => preferences?.onAfterSceneLoaded());
      current.resolve(true);
      return;
    }
    fileDropBusyRef.current = true;
    try {
      if (!(await confirmLeavingCanvas())) {
        current.resolve(false);
        return;
      }
      if (activeRef.current) {
        detach(
          `Opened a file, so the canvas is no longer saved to "${linked.name}". The saved copy is unchanged.`,
        );
      }
      preferences?.onBeforeProgrammaticSceneChange();
      window.requestAnimationFrame(() => preferences?.onAfterSceneLoaded());
      current.resolve(true);
    } catch {
      current.resolve(false);
    } finally {
      fileDropBusyRef.current = false;
    }
  }, [confirmLeavingCanvas, detach, preferences]);

  const handleFileDropAppend = useCallback(async () => {
    const current = pendingFileDropRef.current;
    pendingFileDropRef.current = null;
    setPendingFileDrop(null);
    if (!current) {
      return;
    }
    fileDropBusyRef.current = true;
    try {
      // Mark as own BEFORE loadFromBlob so the re-dispatched custom event
      // does not abort or reopen the dialog.
      ownBlobsRef.current.add(current.blob);
      const data = await loadFromBlob(
        current.blob,
        excalidrawAPI.getAppState(),
        null,
      );
      const prepared = prepareAppendedScene(
        excalidrawAPI.getSceneElementsIncludingDeleted(),
        excalidrawAPI.getFiles(),
        data.elements,
        data.files,
      );
      if (!prepared) {
        excalidrawAPI.setToast({
          message: "The file has no elements to append.",
          duration: 4000,
        });
        return;
      }
      if (prepared.filesToAdd.length > 0) {
        excalidrawAPI.addFiles(prepared.filesToAdd);
      }
      const selectedElementIds: Record<string, true> = {};
      for (const id of prepared.appendedIds) {
        selectedElementIds[id] = true;
      }
      excalidrawAPI.updateScene({
        elements: prepared.elements,
        appState: { selectedElementIds },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      excalidrawAPI.scrollToContent(prepared.appendedElements, {
        fitToContent: false,
      });
      excalidrawAPI.setToast({
        message: `Appended ${prepared.appendedElements.length} ${
          prepared.appendedElements.length === 1 ? "element" : "elements"
        } from "${current.fileName}".`,
        duration: 4000,
      });
    } catch (error) {
      excalidrawAPI.setToast({
        message: `Could not append "${current.fileName}": ${errorMessage(
          error,
        )}`,
        duration: 6000,
        closable: true,
      });
    } finally {
      fileDropBusyRef.current = false;
      current.resolve(false);
    }
  }, [excalidrawAPI]);

  // Retry a failed save as soon as the browser is back online.
  useEffect(() => {
    const onOnline = () => {
      if (timerRef.current !== null && !blockedRef.current) {
        saveNow();
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [saveNow]);

  // Autosave on scene changes.
  useEffect(() => {
    return excalidrawAPI.onChange((elements, appState, files) => {
      const ids = new Set(elements.map((element) => element.id));
      const prevIds = prevIdsRef.current;
      prevIdsRef.current = ids;
      const linked = activeRef.current;
      if (!linked || suppressRef.current) {
        return;
      }
      const signature = sceneSignature(elements, appState, files);
      const replaced =
        !!prevIds &&
        prevIds.size > 0 &&
        ![...ids].some((id) => prevIds.has(id));

      if (awaitingTabSyncRef.current) {
        if (replaced || signature === linked.savedSignature) {
          awaitingTabSyncRef.current = false;
        }
        return;
      }
      if (replaced) {
        detach(
          `The canvas was replaced, so it is no longer saved to "${linked.name}". The saved copy is unchanged.`,
        );
        return;
      }
      if (
        signature !== linked.savedSignature &&
        !adoptOtherTabSave(signature)
      ) {
        scheduleSave();
      }
    });
  }, [excalidrawAPI, adoptOtherTabSave, detach, scheduleSave]);

  // Flush (with keepalive for small scenes) when the tab is hidden or
  // unloaded; warn before closing with unsaved changes unless signing out.
  useEffect(() => {
    const onVisibility = () => {
      if (
        document.hidden &&
        timerRef.current !== null &&
        !signingOutRef.current
      ) {
        saveNow({ keepalive: true });
      }
    };
    const onPageHide = () => {
      if (timerRef.current !== null && !signingOutRef.current) {
        saveNow({ keepalive: true });
      }
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (signingOutRef.current) {
        return;
      }
      if (timerRef.current !== null) {
        saveNow({ keepalive: true });
      }
      if (timerRef.current !== null || savingRef.current !== null) {
        preventUnload(event);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [saveNow]);

  // On startup, reconcile any previous unload keepalive save (serialized via
  // savingRef so autosave/sign-out never race it with a stale ETag), then save
  // anything that changed since the last successful save.
  useEffect(() => {
    const linked = activeRef.current;
    if (!linked) {
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    let loadingRetries = 0;

    const runStartup = () => {
      void (async () => {
        if (cancelled || !activeRef.current) {
          return;
        }
        if (excalidrawAPI.getAppState().isLoading) {
          if (loadingRetries < 10) {
            loadingRetries += 1;
            timer = window.setTimeout(runStartup, 500);
          }
          return;
        }
        const pending = loadPendingKeepalive();
        const current = activeRef.current;
        if (
          pending &&
          current &&
          pending.id === current.id &&
          normalizeEtag(pending.baseEtag) === normalizeEtag(current.etag)
        ) {
          let hold: Promise<void> | null = null;
          hold = (async () => {
            try {
              const fetched = await getCloudDrawing(pending.id);
              if (cancelled) {
                return;
              }
              const stillCurrent = activeRef.current;
              if (
                !stillCurrent ||
                stillCurrent.id !== pending.id ||
                normalizeEtag(stillCurrent.etag) !==
                  normalizeEtag(pending.baseEtag)
              ) {
                return;
              }
              if (
                fetched.etag &&
                normalizeEtag(fetched.etag) !== normalizeEtag(pending.baseEtag)
              ) {
                const text = await fetched.blob.text();
                if (cancelled) {
                  return;
                }
                const { byteLength, hash } = hashScenePayload(text);
                const latest = activeRef.current;
                if (
                  latest &&
                  latest.id === pending.id &&
                  normalizeEtag(latest.etag) ===
                    normalizeEtag(pending.baseEtag) &&
                  byteLength === pending.byteLength &&
                  hash === pending.hash
                ) {
                  // Our keepalive PUT succeeded after unload and nobody else
                  // modified the drawing: safely adopt the new ETag.
                  blockedRef.current = false;
                  setActive({
                    ...latest,
                    name: fetched.name,
                    etag: fetched.etag,
                    savedSignature: pending.signature,
                  });
                }
              }
              clearPendingKeepaliveIf(pending.id, pending.baseEtag);
            } catch (error) {
              if (cancelled) {
                return;
              }
              if (error instanceof CloudDrawingsError && error.isNotFound) {
                detach(
                  `"${current.name}" was deleted from My drawings, so the canvas is no longer saved to it.`,
                );
              }
              // Transient network error: keep the marker so a later reload can
              // still reconcile.
            } finally {
              if (savingRef.current === hold) {
                savingRef.current = null;
              }
            }
          })();
          savingRef.current = hold;
          await hold;
          if (resaveRef.current && !cancelled) {
            resaveRef.current = false;
            const nextKeepalive = resaveKeepaliveRef.current;
            resaveKeepaliveRef.current = false;
            await saveNow({ keepalive: nextKeepalive });
            return;
          }
        } else if (pending && current && pending.id === current.id) {
          clearPendingKeepaliveIf(pending.id, pending.baseEtag);
        }
        if (cancelled || !activeRef.current) {
          return;
        }
        const { elements, signature } = currentScene();
        prevIdsRef.current ??= new Set(elements.map((element) => element.id));
        if (signature !== activeRef.current.savedSignature) {
          scheduleSave();
        } else {
          setSaveState({ kind: "saved", at: Date.now() });
        }
      })();
    };

    timer = window.setTimeout(runStartup, 1500);
    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- dialog actions -------------------------------------------------------

  const openDrawing = async (
    info: Pick<CloudDrawingInfo, "id" | "name" | "workspaceId">,
    { discardLocal = false } = {},
  ) => {
    if (isCollaborating) {
      throw new Error(
        "Stop the live collaboration session before opening a drawing.",
      );
    }
    if (!discardLocal && activeRef.current?.id === info.id) {
      // Already open (and autosaving); nothing to load.
      return true;
    }
    if (!discardLocal && !(await confirmLeavingCanvas())) {
      return false;
    }
    const { blob, name, etag } = await getCloudDrawing(info.id);
    ownBlobsRef.current.add(blob);
    const data = await loadFromBlob(
      blob,
      excalidrawAPI.getAppState(),
      excalidrawAPI.getSceneElementsIncludingDeleted(),
    );
    clearTimer();
    suppressRef.current = true;
    preferences?.onBeforeProgrammaticSceneChange();
    try {
      excalidrawAPI.addFiles(Object.values(data.files));
      excalidrawAPI.updateScene({
        elements: data.elements,
        appState: { ...data.appState, name },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      excalidrawAPI.history.clear();
      markBaseline({
        id: info.id,
        name,
        etag,
        workspaceId: info.workspaceId ?? null,
      });
    } finally {
      preferences?.onAfterSceneLoaded();
      suppressRef.current = false;
    }
    excalidrawAPI.scrollToContent(undefined, { fitToContent: true });
    return true;
  };

  const saveAsNew = async (rawName: string, workspaceId: string | null) => {
    const name = rawName.trim() || DEFAULT_NAME;
    const { elements, appState, files } = currentScene();
    const json = serializeAsJSON(elements, appState, files, "local");
    clearTimer();
    const info = await createCloudDrawing(name, json, workspaceId);
    excalidrawAPI.updateScene({
      appState: { name: info.name },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    markBaseline({
      id: info.id,
      name: info.name,
      etag: info.etag,
      workspaceId: info.workspaceId ?? null,
    });
    scheduleThumbnail(info.id, info.etag, { elements, appState, files }, true);
    excalidrawAPI.setToast({
      message: `Saved to My drawings as "${info.name}". Changes are now saved automatically.`,
      duration: 5000,
    });
  };

  /** "New drawing here": a blank drawing created in the given workspace. */
  const newDrawingIn = async (workspaceId: string | null, rawName: string) => {
    if (isCollaborating) {
      throw new Error(
        "Stop the live collaboration session before starting a new drawing.",
      );
    }
    if (!(await confirmLeavingCanvas())) {
      return false;
    }
    // Create it first: if that fails, the canvas and its link stay as they are.
    const name = rawName.trim() || DEFAULT_NAME;
    const info = await createCloudDrawing(
      name,
      serializeAsJSON([], excalidrawAPI.getAppState(), {}, "local"),
      workspaceId,
    );
    clearTimer();
    suppressRef.current = true;
    preferences?.onBeforeProgrammaticSceneChange();
    try {
      excalidrawAPI.resetScene();
      excalidrawAPI.history.clear();
      excalidrawAPI.updateScene({
        appState: { name: info.name },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      markBaseline({
        id: info.id,
        name: info.name,
        etag: info.etag,
        workspaceId: info.workspaceId ?? null,
      });
    } finally {
      preferences?.onAfterResetScene();
      suppressRef.current = false;
    }
    return true;
  };

  // A move never changes the drawing's ETag, so it doesn't need the save lock.
  const moveDrawings = async (
    ids: string[],
    workspaceId: string | null,
  ): Promise<MoveResult> => {
    let result: MoveResult;
    if (ids.length === 1) {
      await moveCloudDrawing(ids[0], workspaceId);
      result = { moved: ids, failed: [] };
    } else {
      result = await moveCloudDrawings(ids, workspaceId);
    }
    const linked = activeRef.current;
    if (linked && result.moved.includes(linked.id)) {
      setActive({ ...linked, workspaceId });
    }
    return result;
  };

  const addWorkspace = async (name: string) => {
    const created = await createWorkspace(name);
    await refreshWorkspaces();
    return created;
  };

  const editWorkspace = async (ws: Workspace, name: string) => {
    const renamed = await renameWorkspace(ws.id, name);
    await refreshWorkspaces();
    return renamed;
  };

  const removeWorkspace = async (
    ws: Workspace,
    mode?: "delete" | "unassign",
  ) => {
    if (mode === "delete") {
      thumbnailSchedulerRef.current?.cancelAll();
    }
    try {
      await deleteWorkspace(ws.id, mode);
    } finally {
      if (mode === "delete") {
        thumbnailCacheRef.current?.clear();
      }
      await refreshWorkspaces().catch(() => undefined);
    }
    const linked = activeRef.current;
    if (linked?.workspaceId === ws.id) {
      if (mode === "delete") {
        detach(
          `"${linked.name}" was deleted with its workspace, so the canvas is no longer saved to it.`,
        );
      } else {
        setActive({ ...linked, workspaceId: null });
      }
    }
  };

  const startBlank = async () => {
    if (isCollaborating) {
      throw new Error(
        "Stop the live collaboration session before starting a new drawing.",
      );
    }
    if (!(await confirmLeavingCanvas())) {
      return false;
    }
    detach();
    preferences?.onBeforeProgrammaticSceneChange();
    try {
      excalidrawAPI.resetScene();
      excalidrawAPI.history.clear();
    } finally {
      preferences?.onAfterResetScene();
    }
    return true;
  };

  const rename = async (info: CloudDrawingInfo, name: string) => {
    // Never run alongside an autosave of the same drawing: both change the
    // ETag, so whichever ran second would fail (or use a stale one).
    while (savingRef.current) {
      await savingRef.current;
    }
    const linked = activeRef.current;
    if (linked?.id !== info.id) {
      return renameCloudDrawing(info.id, name, info.etag);
    }
    const task = renameCloudDrawing(info.id, name, linked.etag);
    const hold = task.then(
      (updated) => {
        lastSavedRef.current = {
          id: info.id,
          etag: updated.etag,
          signature: linked.savedSignature,
        };
      },
      () => undefined,
    );
    savingRef.current = hold;
    try {
      const updated = await task;
      const current = activeRef.current;
      if (current?.id === info.id) {
        // A rename changes the blob's ETag, but not its content.
        setActive({ ...current, name: updated.name, etag: updated.etag });
        excalidrawAPI.updateScene({
          appState: { name: updated.name },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      }
      return updated;
    } finally {
      if (savingRef.current === hold) {
        savingRef.current = null;
      }
      if (resaveRef.current) {
        resaveRef.current = false;
        const nextKeepalive = resaveKeepaliveRef.current;
        resaveKeepaliveRef.current = false;
        saveNow({ keepalive: nextKeepalive });
      }
    }
  };

  const flushActiveIfPending = useCallback(async (): Promise<boolean> => {
    if (!activeRef.current) {
      return true;
    }
    if (
      !blockedRef.current &&
      (timerRef.current !== null || savingRef.current !== null)
    ) {
      await saveNow();
      for (let i = 0; i < 5 && savingRef.current; i++) {
        await savingRef.current;
      }
    }
    const linked = activeRef.current;
    if (!linked) {
      return true;
    }
    if (blockedRef.current) {
      return false;
    }
    return currentScene().signature === linked.savedSignature;
  }, [currentScene, saveNow]);

  const duplicate = async (info: CloudDrawingInfo) => {
    if (activeRef.current?.id === info.id) {
      const synced = await flushActiveIfPending();
      if (
        !synced &&
        !window.confirm(
          `Your latest changes to "${info.name}" could not be saved yet. Duplicate the last saved server version instead?`,
        )
      ) {
        return info;
      }
    }
    return duplicateCloudDrawing(info.id);
  };

  const remove = async (info: CloudDrawingInfo) => {
    invalidateThumbnail(info.id);
    await deleteCloudDrawing(info.id);
    if (activeRef.current?.id === info.id) {
      detach();
    }
  };

  const restoreVersion = async (
    drawing: CloudDrawingInfo,
    versionId: string,
  ): Promise<CloudDrawingInfo | null> => {
    const linked = activeRef.current;
    if (linked?.id !== drawing.id) {
      thumbnailSchedulerRef.current?.cancel(drawing.id);
      const restored = await restoreDrawingVersion(
        drawing.id,
        versionId,
        drawing.etag,
      );
      thumbnailCacheRef.current?.invalidate(drawing.id);
      return restored;
    }
    if (isCollaborating) {
      throw new Error(
        "Stop the live collaboration session before restoring a version.",
      );
    }
    const synced = await flushActiveIfPending();
    if (
      !synced &&
      !window.confirm(
        `Your latest changes to "${drawing.name}" could not be saved yet. Restoring this version will replace the current canvas. Continue?`,
      )
    ) {
      return null;
    }
    while (savingRef.current) {
      await savingRef.current;
    }
    clearTimer();
    const current = activeRef.current;
    // When synced, use the post-flush ETag so restore never 412s against its
    // own flush. When recovering from conflict (blockedRef === true), use the
    // freshly fetched drawing ETag instead of the stale local ETag.
    const ifMatch =
      synced && !blockedRef.current && current?.id === drawing.id
        ? current.etag
        : drawing.etag;
    let updated: CloudDrawingInfo | null = null;
    let restoredOnServer = false;
    const hold = (async () => {
      thumbnailSchedulerRef.current?.cancel(drawing.id);
      updated = await restoreDrawingVersion(drawing.id, versionId, ifMatch);
      restoredOnServer = true;
      thumbnailCacheRef.current?.invalidate(drawing.id);
      resaveRef.current = false;
      resaveKeepaliveRef.current = false;
      clearPendingKeepaliveIf(drawing.id);
      const fetched = await getCloudDrawing(drawing.id);
      ownBlobsRef.current.add(fetched.blob);
      const data = await loadFromBlob(
        fetched.blob,
        excalidrawAPI.getAppState(),
        excalidrawAPI.getSceneElementsIncludingDeleted(),
      );
      suppressRef.current = true;
      preferences?.onBeforeProgrammaticSceneChange();
      try {
        excalidrawAPI.addFiles(Object.values(data.files));
        excalidrawAPI.updateScene({
          elements: data.elements,
          appState: { ...data.appState, name: updated.name },
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        excalidrawAPI.history.clear();
        markBaseline({
          id: updated.id,
          name: updated.name,
          etag: updated.etag,
          workspaceId:
            activeRef.current?.id === updated.id
              ? activeRef.current.workspaceId
              : drawing.workspaceId ?? null,
        });
      } finally {
        preferences?.onAfterSceneLoaded();
        suppressRef.current = false;
      }
      scheduleThumbnail(
        updated.id,
        updated.etag,
        {
          elements: data.elements,
          appState: {
            viewBackgroundColor: data.appState.viewBackgroundColor,
            theme: excalidrawAPI.getAppState().theme,
          },
          files: data.files,
        },
        true,
      );
      excalidrawAPI.scrollToContent(undefined, { fitToContent: true });
      lastSavedRef.current = {
        id: updated.id,
        etag: updated.etag,
        signature: activeRef.current?.savedSignature ?? null,
      };
      excalidrawAPI.setToast({
        message: `Restored previous version of "${updated.name}".`,
        duration: 5000,
      });
    })();
    savingRef.current = hold;
    try {
      await hold;
      return updated;
    } catch (error) {
      if (restoredOnServer && updated) {
        const saved: CloudDrawingInfo = updated;
        if (activeRef.current?.id === saved.id) {
          blockedRef.current = true;
          setSaveState({
            kind: "conflict",
            message:
              "Version was restored on the server, but reloading the canvas failed. Reload the saved version to continue.",
          });
        }
        excalidrawAPI.setToast({
          message: `Restored "${
            saved.name
          }" on the server, but could not reload the canvas: ${errorMessage(
            error,
          )}. Re-open it from My drawings.`,
          duration: 8000,
          closable: true,
        });
        return saved;
      }
      throw error;
    } finally {
      if (savingRef.current === hold) {
        savingRef.current = null;
      }
      if (!restoredOnServer && resaveRef.current) {
        resaveRef.current = false;
        const nextKeepalive = resaveKeepaliveRef.current;
        resaveKeepaliveRef.current = false;
        saveNow({ keepalive: nextKeepalive });
      }
    }
  };

  const openVersionAsCopy = async (
    drawing: CloudDrawingInfo,
    sceneText: string,
    copyName: string,
  ): Promise<boolean> => {
    if (isCollaborating) {
      throw new Error(
        "Stop the live collaboration session before opening a copy.",
      );
    }
    if (!(await confirmLeavingCanvas())) {
      return false;
    }
    const targetWorkspaceId =
      drawing.workspaceId &&
      workspaces?.some((ws) => ws.id === drawing.workspaceId && !ws.deleteMode)
        ? drawing.workspaceId
        : null;
    const blob = new Blob([sceneText], { type: "application/json" });
    ownBlobsRef.current.add(blob);
    // Validate and parse before creating the server copy so a malformed
    // snapshot never leaves an orphaned drawing behind.
    const data = await loadFromBlob(
      blob,
      excalidrawAPI.getAppState(),
      excalidrawAPI.getSceneElementsIncludingDeleted(),
    );
    const created = await createCloudDrawing(
      copyName,
      sceneText,
      targetWorkspaceId,
    );
    clearTimer();
    suppressRef.current = true;
    preferences?.onBeforeProgrammaticSceneChange();
    try {
      excalidrawAPI.addFiles(Object.values(data.files));
      excalidrawAPI.updateScene({
        elements: data.elements,
        appState: { ...data.appState, name: created.name },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      excalidrawAPI.history.clear();
      markBaseline({
        id: created.id,
        name: created.name,
        etag: created.etag,
        workspaceId: created.workspaceId ?? null,
      });
    } finally {
      preferences?.onAfterSceneLoaded();
      suppressRef.current = false;
    }
    scheduleThumbnail(
      created.id,
      created.etag,
      {
        elements: data.elements,
        appState: {
          viewBackgroundColor: data.appState.viewBackgroundColor,
          theme: excalidrawAPI.getAppState().theme,
        },
        files: data.files,
      },
      true,
    );
    excalidrawAPI.scrollToContent(undefined, { fitToContent: true });
    excalidrawAPI.setToast({
      message: `Opened snapshot as "${created.name}".`,
      duration: 5000,
    });
    return true;
  };

  const resolveConflict = async (
    choice: "overwrite" | "reload" | "copy",
    copyName: string,
  ) => {
    const linked = activeRef.current;
    if (!linked) {
      return;
    }
    clearPendingKeepaliveIf(linked.id);
    if (choice === "overwrite") {
      blockedRef.current = false;
      await saveNow({ overwrite: true });
    } else if (choice === "reload") {
      await openDrawing(linked, { discardLocal: true });
    } else {
      await saveAsNew(copyName, linked.workspaceId);
    }
  };

  const signOut = useCallback(async () => {
    if (signingOutRef.current) {
      return;
    }
    signingOutRef.current = true;
    setSigningOut(true);
    let navigating = false;
    try {
      if (
        activeRef.current &&
        !blockedRef.current &&
        (timerRef.current !== null || savingRef.current !== null)
      ) {
        excalidrawAPI.setToast({ message: "Signing out…", duration: 3000 });
      }
      if (!(await confirmLeavingCanvas("signout"))) {
        return;
      }
      thumbnailSchedulerRef.current?.cancelAll();
      if (hasPendingLibraryChanges()) {
        for (let i = 0; i < 4 && hasPendingLibraryChanges(); i++) {
          const ok = await flushCloudLibraryNow();
          if (!ok) {
            break;
          }
        }
        if (
          hasPendingLibraryChanges() &&
          !window.confirm(
            "Your latest shape library changes could not be saved to the cloud and will be cleared. Sign out anyway?",
          )
        ) {
          return;
        }
      }
      if (preferences?.hasPendingChanges()) {
        for (let i = 0; i < 3 && preferences.hasPendingChanges(); i++) {
          const ok = await preferences.flushNow();
          if (!ok) {
            break;
          }
        }
      }
      preferences?.beginSignOut();
      detach();
      // Reset the in-memory scene, title AND synced editor preferences BEFORE
      // removing localStorage keys so Excalidraw's own unload flush writes an
      // empty default canvas instead of restoring the signed-out user's
      // private diagram, name, or styles on a shared browser. Do NOT call
      // setAppTheme() here — its React useLayoutEffect would re-write
      // excalidraw-theme after removeItem.
      suppressRef.current = true;
      excalidrawAPI.resetScene();
      excalidrawAPI.updateScene({
        appState: { name: DEFAULT_NAME, ...DEFAULT_RESET_APP_STATE },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      excalidrawAPI.history.clear();
      try {
        localStorage.removeItem("excalidraw");
        localStorage.removeItem("excalidraw-state");
      } catch {}
      clearPreferencesLocalStorage();
      await clearLocalLibraryOnSignOut(excalidrawAPI);
      thumbnailSchedulerRef.current?.cancelAll();
      thumbnailCacheRef.current?.clear();
      // Clear preference keys again synchronously immediately before navigation.
      clearPreferencesLocalStorage();
      navigating = true;
      window.location.assign(LOGOUT_URL);
    } catch (error) {
      excalidrawAPI.setToast({
        message: `Could not sign out: ${errorMessage(error)}`,
        duration: 6000,
        closable: true,
      });
    } finally {
      if (!navigating) {
        suppressRef.current = false;
        signingOutRef.current = false;
        setSigningOut(false);
      }
    }
  }, [confirmLeavingCanvas, detach, excalidrawAPI, preferences, setSigningOut]);

  const signOutRef = useRef(signOut);
  signOutRef.current = signOut;
  useEffect(() => {
    setSignOutAction({ run: () => signOutRef.current() });
    return () => setSignOutAction(null);
  }, [setSignOutAction]);

  return {
    active,
    saveState,
    workspaces,
    currentUser,
    signingOut,
    openDrawing,
    saveAsNew,
    startBlank,
    newDrawingIn,
    rename,
    duplicate,
    restoreVersion,
    openVersionAsCopy,
    flushActiveIfPending,
    pendingFileDrop,
    handleFileDropReplace,
    handleFileDropAppend,
    handleFileDropCancel,
    remove,
    moveDrawings,
    loadDrawings,
    refreshWorkspaces,
    refreshCurrentUser,
    addWorkspace,
    editWorkspace,
    removeWorkspace,
    detach: () => detach(),
    retry: () => {
      blockedRef.current = false;
      thumbnailSchedulerRef.current?.resetSignedOut();
      return saveNow();
    },
    resolveConflict,
    signOut,
    thumbnailCache: thumbnailCacheRef.current,
    invalidateThumbnail,
  };
};
