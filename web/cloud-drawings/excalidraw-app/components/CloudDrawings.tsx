// "My drawings": a per-user library of drawings stored in Azure Blob Storage
// via the self-hosted backend. The canvas can be linked to one drawing at a
// time; while linked, changes are autosaved (debounced) with optimistic
// concurrency (ETag / If-Match) so that two tabs or browsers can't silently
// overwrite each other. Each tab saves with its own ETag; it only takes over
// another tab's ETag once its canvas matches what that tab saved.

import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import { TextField } from "@excalidraw/excalidraw/components/TextField";
import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { MainMenu } from "@excalidraw/excalidraw/index";
import { hashElementsVersion } from "@excalidraw/element";
import { preventUnload } from "@excalidraw/common";
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import { atom, useAtom, useAtomValue, useSetAtom } from "../app-jotai";
import {
  ACTIVE_CLOUD_DRAWING_STORAGE_KEY,
  CloudDrawingsError,
  createCloudDrawing,
  createWorkspace,
  deleteCloudDrawing,
  deleteWorkspace,
  getCloudDrawing,
  listCloudDrawings,
  listWorkspaces,
  loadActiveCloudDrawing,
  moveCloudDrawing,
  moveCloudDrawings,
  renameCloudDrawing,
  renameWorkspace,
  saveActiveCloudDrawing,
  updateCloudDrawing,
  WORKSPACES_REVISION_STORAGE_KEY,
} from "../data/cloudDrawings";

import "./CloudDrawings.scss";

import type {
  ActiveCloudDrawing,
  CloudDrawingInfo,
  MoveResult,
  Workspace,
} from "../data/cloudDrawings";

const AUTOSAVE_DEBOUNCE_MS = 2000;
const AUTOSAVE_MAX_WAIT_MS = 10000;
const RETRY_MS = 15000;
const DEFAULT_NAME = "Untitled drawing";
const PERSONAL = "Personal";
// <select> value for the virtual Personal group (workspace IDs are 12
// characters long, so they can't collide with it).
const PERSONAL_VALUE = "personal";

// Captured at module load, before the app clears share/room links from the URL.
const initialHash = typeof window !== "undefined" ? window.location.hash : "";
const isSharedSceneHash = (hash: string) => /^#(room|json)=/.test(hash);

type SaveState =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "saving" }
  | { kind: "saved"; at: number }
  | { kind: "empty" }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string };

export const cloudDrawingsDialogOpenAtom = atom(false);
const activeCloudDrawingAtom = atom<ActiveCloudDrawing | null>(
  loadActiveCloudDrawing(),
);
const saveStateAtom = atom<SaveState>({ kind: "idle" });
// null until loaded (or when the API isn't reachable).
const workspacesAtom = atom<Workspace[] | null>(null);

/**
 * Where a drawing lives: a workspace name, "Personal", or null while the
 * workspaces haven't loaded yet.
 */
const locationName = (
  workspaceId: string | null | undefined,
  workspaces: Workspace[] | null,
) => {
  if (!workspaceId) {
    return PERSONAL;
  }
  if (!workspaces) {
    return null;
  }
  return workspaces.find((ws) => ws.id === workspaceId)?.name ?? PERSONAL;
};

const toWorkspaceId = (value: string) =>
  value === PERSONAL_VALUE ? null : value;

const sceneSignature = (
  elements: readonly ExcalidrawElement[],
  appState: Pick<AppState, "viewBackgroundColor">,
  files: BinaryFiles,
) =>
  `${hashElementsVersion(elements)}:${Object.keys(files).length}:${
    appState.viewBackgroundColor
  }`;

const hasVisibleElements = (elements: readonly ExcalidrawElement[]) =>
  elements.some((element) => !element.isDeleted);

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export const cloudIcon = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M7 18a4.6 4.4 0 0 1 0 -9a5 4.5 0 0 1 11 2h1a3.5 3.5 0 0 1 0 7h-12" />
  </svg>
);

const statusLabel = (state: SaveState, active: ActiveCloudDrawing | null) => {
  if (!active) {
    return "";
  }
  switch (state.kind) {
    case "pending":
    case "saving":
      return "Saving…";
    case "conflict":
      return "Conflict";
    case "error":
      return "Not saved";
    case "empty":
      return "Empty - not saved";
    default:
      return "Saved";
  }
};

// --- top-right trigger + main menu item ------------------------------------

export const CloudDrawingsTrigger = () => {
  const setOpen = useSetAtom(cloudDrawingsDialogOpenAtom);
  const active = useAtomValue(activeCloudDrawingAtom);
  const workspaces = useAtomValue(workspacesAtom);
  const state = useAtomValue(saveStateAtom);
  const isProblem = state.kind === "error" || state.kind === "conflict";
  const status = statusLabel(state, active);
  const location = active ? locationName(active.workspaceId, workspaces) : null;
  const fullName = active
    ? location
      ? `${location} / ${active.name}`
      : active.name
    : "";
  return (
    <button
      type="button"
      className={clsx("CloudDrawingsTrigger", {
        "CloudDrawingsTrigger--problem": isProblem,
        "CloudDrawingsTrigger--busy":
          state.kind === "saving" || state.kind === "pending",
      })}
      onClick={() => setOpen(true)}
      title={
        active
          ? `Autosaving to "${fullName}" in My drawings${
              "message" in state ? ` - ${state.message}` : ""
            }`
          : "Open or save drawings in your cloud library"
      }
      data-testid="cloud-drawings-trigger"
    >
      <span className="CloudDrawingsTrigger__icon">{cloudIcon}</span>
      {active ? (
        <>
          <span className="CloudDrawingsTrigger__name">
            {location && (
              <span
                className="CloudDrawingsTrigger__location"
                data-testid="cloud-drawings-location"
              >
                {location} /{" "}
              </span>
            )}
            {active.name}
          </span>
          <span className="CloudDrawingsTrigger__status">{status}</span>
        </>
      ) : (
        <span className="CloudDrawingsTrigger__name">My drawings</span>
      )}
    </button>
  );
};

export const CloudDrawingsMenuItem = () => {
  const setOpen = useSetAtom(cloudDrawingsDialogOpenAtom);
  return (
    <MainMenu.Item
      icon={cloudIcon}
      onSelect={() => setOpen(true)}
      data-testid="cloud-drawings-menu-item"
    >
      My drawings
    </MainMenu.Item>
  );
};

// --- manager (autosave) + dialog -------------------------------------------

export const CloudDrawings = ({
  excalidrawAPI,
  isCollaborating,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI;
  isCollaborating: boolean;
}) => {
  const [isOpen, setOpen] = useAtom(cloudDrawingsDialogOpenAtom);
  const [active, setActiveState] = useAtom(activeCloudDrawingAtom);
  const [saveState, setSaveState] = useAtom(saveStateAtom);
  const [workspaces, setWorkspaces] = useAtom(workspacesAtom);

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
  const blockedRef = useRef(false); // conflict / signed out: no autosave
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
      setActive(null);
      setSaveState({ kind: "idle" });
      if (message) {
        excalidrawAPI.setToast({ message, duration: 6000, closable: true });
      }
    },
    [excalidrawAPI, setActive, setSaveState],
  );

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

  // Load workspace names for the editor location; a moved linked drawing
  // shows its new location after a reload.
  useEffect(() => {
    refreshWorkspaces().catch(() => undefined);
    if (activeRef.current) {
      loadDrawings().catch(() => undefined);
    }
  }, [refreshWorkspaces, loadDrawings]);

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
    async (opts: { overwrite?: boolean } = {}): Promise<void> => {
      clearTimer();
      if (savingRef.current) {
        resaveRef.current = true;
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
      setSaveState({ kind: "saving" });
      const run = (async () => {
        try {
          const info = await updateCloudDrawing(linked.id, json, etag);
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
        } catch (error) {
          if (activeRef.current?.id !== linked.id) {
            return;
          }
          if (error instanceof CloudDrawingsError && error.isConflict) {
            blockedRef.current = true;
            setSaveState({ kind: "conflict", message: error.message });
          } else if (error instanceof CloudDrawingsError && error.isNotFound) {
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
            saveNow();
          }
        }
      })();
      savingRef.current = run;
      return run;
    },
    [adoptOtherTabSave, currentScene, detach, setActive, setSaveState],
  );

  /**
   * Before the canvas is replaced: saves pending edits of the linked drawing
   * and asks before discarding anything that is not saved to My drawings.
   */
  const confirmLeavingCanvas = useCallback(async () => {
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
        "The current canvas is not saved to My drawings and will be replaced. Continue?",
      );
    }
    if (signature === linked.savedSignature) {
      return true;
    }
    return window.confirm(
      `Your latest changes to "${linked.name}" could not be saved to My drawings and will be lost. Continue anyway?\n\nCancel to keep them (for example with "Save copy").`,
    );
  }, [currentScene, saveNow]);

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

  // Before a scene file (Open, drag and drop) replaces the canvas: save
  // pending edits, or let the user cancel the load. Upstream awaits this via
  // the hook in loadSceneOrLibraryFromBlob (see app-integration.patch).
  useEffect(() => {
    const onFileLoaded = (event: Event) => {
      const { blob, waitUntil } = (
        event as CustomEvent<{
          blob: Blob;
          waitUntil: (leave: Promise<boolean>) => void;
        }>
      ).detail;
      const linked = activeRef.current;
      if (!linked || ownBlobsRef.current.has(blob)) {
        return;
      }
      waitUntil(
        (async () => {
          try {
            if (!(await confirmLeavingCanvas())) {
              return false;
            }
          } catch {
            return false;
          }
          if (activeRef.current) {
            detach(
              `Opened a file, so the canvas is no longer saved to "${linked.name}". The saved copy is unchanged.`,
            );
          }
          return true;
        })(),
      );
    };
    window.addEventListener("excalidraw-azure:scene-file-loaded", onFileLoaded);
    return () =>
      window.removeEventListener(
        "excalidraw-azure:scene-file-loaded",
        onFileLoaded,
      );
  }, [confirmLeavingCanvas, detach]);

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

  // Flush when the tab is hidden; warn before closing with unsaved changes.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden && timerRef.current !== null) {
        saveNow();
      }
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (timerRef.current !== null || savingRef.current) {
        saveNow();
        preventUnload(event);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [saveNow]);

  // On startup, save anything that changed since the last successful save
  // (e.g. the tab was closed mid-debounce).
  useEffect(() => {
    const linked = activeRef.current;
    if (!linked) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (excalidrawAPI.getAppState().isLoading || !activeRef.current) {
        return;
      }
      const { elements, signature } = currentScene();
      prevIdsRef.current ??= new Set(elements.map((element) => element.id));
      if (signature !== activeRef.current.savedSignature) {
        scheduleSave();
      } else {
        setSaveState({ kind: "saved", at: Date.now() });
      }
    }, 1500);
    return () => window.clearTimeout(timer);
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
    try {
      await deleteWorkspace(ws.id, mode);
    } finally {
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
    excalidrawAPI.resetScene();
    excalidrawAPI.history.clear();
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
        saveNow();
      }
    }
  };

  const remove = async (info: CloudDrawingInfo) => {
    await deleteCloudDrawing(info.id);
    if (activeRef.current?.id === info.id) {
      detach();
    }
  };

  const resolveConflict = async (
    choice: "overwrite" | "reload" | "copy",
    copyName: string,
  ) => {
    const linked = activeRef.current;
    if (!linked) {
      return;
    }
    if (choice === "overwrite") {
      blockedRef.current = false;
      await saveNow({ overwrite: true });
    } else if (choice === "reload") {
      await openDrawing(linked, { discardLocal: true });
    } else {
      await saveAsNew(copyName, linked.workspaceId);
    }
  };

  if (!isOpen) {
    return null;
  }

  return (
    <CloudDrawingsDialog
      onClose={() => setOpen(false)}
      active={active}
      saveState={saveState}
      workspaces={workspaces}
      defaultName={excalidrawAPI.getName() || DEFAULT_NAME}
      onOpen={openDrawing}
      onSaveAsNew={saveAsNew}
      onStartBlank={startBlank}
      onNewDrawingIn={newDrawingIn}
      onRename={rename}
      onDelete={remove}
      onMove={moveDrawings}
      onLoadDrawings={loadDrawings}
      onRefreshWorkspaces={refreshWorkspaces}
      onCreateWorkspace={addWorkspace}
      onRenameWorkspace={editWorkspace}
      onDeleteWorkspace={removeWorkspace}
      onDetach={() => detach()}
      onRetry={() => {
        blockedRef.current = false;
        return saveNow();
      }}
      onResolveConflict={resolveConflict}
    />
  );
};

// --- dialog -----------------------------------------------------------------

const formatWhen = (iso: string) => {
  const then = new Date(iso).getTime();
  const seconds = Math.round((then - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const abs = Math.abs(seconds);
  if (abs < 60) {
    return rtf.format(seconds, "second");
  }
  if (abs < 3600) {
    return rtf.format(Math.round(seconds / 60), "minute");
  }
  if (abs < 86400) {
    return rtf.format(Math.round(seconds / 3600), "hour");
  }
  if (abs < 86400 * 7) {
    return rtf.format(Math.round(seconds / 86400), "day");
  }
  return new Date(iso).toLocaleDateString();
};

const formatSize = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const DRAG_TYPE = "application/x-excalidraw-azure-drawings";

type DrawingGroup = {
  key: string; // PERSONAL_VALUE or the workspace ID
  workspace: Workspace | null;
  name: string;
  drawings: CloudDrawingInfo[];
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Personal first, then workspaces with drawings, most recently updated
 * drawing first (ties: older workspace first, then name). Empty workspaces
 * are left out.
 */
const groupDrawings = (
  drawings: CloudDrawingInfo[],
  workspaces: Workspace[],
): DrawingGroup[] => {
  const known = new Set(workspaces.map((ws) => ws.id));
  const personal: DrawingGroup = {
    key: PERSONAL_VALUE,
    workspace: null,
    name: PERSONAL,
    drawings: drawings.filter(
      (d) => !d.workspaceId || !known.has(d.workspaceId),
    ),
  };
  const latest = (group: DrawingGroup) =>
    group.drawings.reduce(
      (max, d) => (d.updatedAt > max ? d.updatedAt : max),
      "",
    );
  const groups = workspaces
    .map((ws) => ({
      key: ws.id,
      workspace: ws,
      name: ws.name,
      drawings: drawings.filter((d) => d.workspaceId === ws.id),
    }))
    .filter((group) => group.drawings.length > 0)
    .sort(
      (a, b) =>
        latest(b).localeCompare(latest(a)) ||
        a.workspace.createdAt.localeCompare(b.workspace.createdAt) ||
        a.name.localeCompare(b.name),
    );
  return [personal, ...groups];
};

const CloudDrawingsDialog = (props: {
  onClose: () => void;
  active: ActiveCloudDrawing | null;
  saveState: SaveState;
  workspaces: Workspace[] | null;
  defaultName: string;
  onOpen: (info: CloudDrawingInfo) => Promise<boolean>;
  onSaveAsNew: (name: string, workspaceId: string | null) => Promise<void>;
  onStartBlank: () => Promise<boolean>;
  onNewDrawingIn: (
    workspaceId: string | null,
    name: string,
  ) => Promise<boolean>;
  onRename: (info: CloudDrawingInfo, name: string) => Promise<CloudDrawingInfo>;
  onDelete: (info: CloudDrawingInfo) => Promise<void>;
  onMove: (ids: string[], workspaceId: string | null) => Promise<MoveResult>;
  onLoadDrawings: () => Promise<CloudDrawingInfo[]>;
  onRefreshWorkspaces: () => Promise<Workspace[]>;
  onCreateWorkspace: (name: string) => Promise<Workspace>;
  onRenameWorkspace: (ws: Workspace, name: string) => Promise<Workspace>;
  onDeleteWorkspace: (
    ws: Workspace,
    mode?: "delete" | "unassign",
  ) => Promise<void>;
  onDetach: () => void;
  onRetry: () => Promise<void>;
  onResolveConflict: (
    choice: "overwrite" | "reload" | "copy",
    copyName: string,
  ) => Promise<void>;
}) => {
  const { active, saveState, onLoadDrawings, onRefreshWorkspaces } = props;
  const workspaces = useMemo(() => props.workspaces ?? [], [props.workspaces]);
  const [drawings, setDrawings] = useState<CloudDrawingInfo[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState(props.defaultName);
  const [saveTarget, setSaveTarget] = useState(PERSONAL_VALUE);
  const [view, setView] = useState<"drawings" | "workspaces">("drawings");
  // Collapse state lives only as long as the dialog is open.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState<string[] | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Workspace | null>(null);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [workspacesFailed, setWorkspacesFailed] = useState(false);
  // Without the workspace list, grouping would wrongly show every drawing
  // under Personal, so the list waits until it has loaded.
  const workspacesUnavailable = props.workspaces === null && workspacesFailed;

  const refresh = useCallback(async () => {
    const [drawingsResult, workspacesResult] = await Promise.allSettled([
      onLoadDrawings(),
      onRefreshWorkspaces(),
    ]);
    // On failure the last loaded workspaces (if any) stay in use.
    setWorkspacesFailed(workspacesResult.status === "rejected");
    if (drawingsResult.status === "fulfilled") {
      const list = drawingsResult.value;
      setDrawings(list);
      const ids = new Set(list.map((d) => d.id));
      setSelected(
        (current) => new Set([...current].filter((id) => ids.has(id))),
      );
    } else {
      setError(errorMessage(drawingsResult.reason));
      setDrawings((current) => current ?? []);
    }
  }, [onLoadDrawings, onRefreshWorkspaces]);

  useEffect(() => {
    refresh();
    // Only on open; later refreshes follow the dialog's own actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (action: () => Promise<unknown> | unknown) => {
    setError("");
    setBusy(true);
    try {
      return await action();
    } catch (error) {
      setError(errorMessage(error));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const targets = workspaces.filter((ws) => !ws.deleteMode);
  const groups = useMemo(
    () => groupDrawings(drawings ?? [], workspaces),
    [drawings, workspaces],
  );
  const shownGroups = new Set(groups.map((group) => group.key));
  const emptyTargets = targets.filter((ws) => !shownGroups.has(ws.id));
  const countIn = (workspaceId: string) =>
    (drawings ?? []).filter((d) => d.workspaceId === workspaceId).length;
  const nameOf = (id: string) => drawings?.find((d) => d.id === id)?.name ?? id;
  const effectiveSaveTarget =
    saveTarget === PERSONAL_VALUE || targets.some((ws) => ws.id === saveTarget)
      ? saveTarget
      : PERSONAL_VALUE;

  const move = (ids: string[], workspaceId: string | null) =>
    run(async () => {
      try {
        const result = await props.onMove(ids, workspaceId);
        const moved = new Set(result.moved);
        setSelected(
          (current) => new Set([...current].filter((id) => !moved.has(id))),
        );
        if (result.failed.length) {
          setError(
            `Could not move ${result.failed.length} of ${plural(
              ids.length,
              "drawing",
            )}: ${result.failed
              .map((f) => `"${nameOf(f.id)}" (${f.error})`)
              .join(", ")}. The others were moved.`,
          );
        }
      } finally {
        await refresh();
      }
    });

  const saveAsNew = () =>
    run(async () => {
      await props.onSaveAsNew(newName, toWorkspaceId(effectiveSaveTarget));
      await refresh();
    });

  const newDrawingIn = (workspaceId: string | null, where: string) => {
    const name = window.prompt(
      `Name of the new drawing in ${where}`,
      DEFAULT_NAME,
    );
    if (name === null) {
      return;
    }
    run(async () => {
      if (await props.onNewDrawingIn(workspaceId, name)) {
        props.onClose();
      }
    });
  };

  const toggleSelected = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });

  const toggleCollapsed = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });

  // Drag and drop: rows are dragged onto group headers or onto the empty
  // workspaces shown while dragging. Events are stopped here so the
  // editor's own drop handler (scene files) never sees them.
  const dropProps = (key: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!dragging) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setDropTarget(key);
    },
    onDragLeave: () =>
      setDropTarget((current) => (current === key ? null : current)),
    onDrop: (event: React.DragEvent) => {
      if (!dragging) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const ids = dragging;
      setDragging(null);
      setDropTarget(null);
      move(ids, toWorkspaceId(key));
    },
    "data-drop-target": dropTarget === key ? "true" : undefined,
  });

  const moveOptions = (current: string | null | undefined) => (
    <>
      <option value="" disabled>
        Move to…
      </option>
      <option value={PERSONAL_VALUE} disabled={!current}>
        {PERSONAL}
      </option>
      {targets.map((ws) => (
        <option key={ws.id} value={ws.id} disabled={ws.id === current}>
          {ws.name}
        </option>
      ))}
    </>
  );

  const deleteWorkspace = (ws: Workspace) => {
    const count = countIn(ws.id);
    if (ws.deleteMode) {
      run(async () => {
        await props.onDeleteWorkspace(ws, "delete");
        await refresh();
      });
    } else if (count === 0) {
      if (window.confirm(`Delete the workspace "${ws.name}"?`)) {
        run(async () => {
          try {
            await props.onDeleteWorkspace(ws);
          } finally {
            await refresh();
          }
        });
      }
    } else {
      setConfirmDelete(ws);
    }
  };

  const status = statusLabel(saveState, active);
  const activeLocation = active
    ? locationName(active.workspaceId, props.workspaces)
    : null;

  const renderRow = (drawing: CloudDrawingInfo) => (
    <div
      key={drawing.id}
      className={clsx("CloudDrawingsDialog__item", {
        "CloudDrawingsDialog__item--active": drawing.id === active?.id,
        "CloudDrawingsDialog__item--selected": selected.has(drawing.id),
      })}
      data-testid="cloud-drawing-item"
      data-drawing-id={drawing.id}
      draggable={!busy}
      onDragStart={(event) => {
        const ids = selected.has(drawing.id) ? [...selected] : [drawing.id];
        event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
        event.dataTransfer.effectAllowed = "move";
        setDragging(ids);
      }}
      onDragEnd={() => {
        setDragging(null);
        setDropTarget(null);
      }}
    >
      <input
        type="checkbox"
        className="CloudDrawingsDialog__item-select"
        checked={selected.has(drawing.id)}
        disabled={busy}
        aria-label={`Select "${drawing.name}"`}
        onChange={() => toggleSelected(drawing.id)}
      />
      <button
        type="button"
        className="CloudDrawingsDialog__item-open"
        disabled={busy}
        title={`Open "${drawing.name}"`}
        onClick={() =>
          run(async () => {
            if (await props.onOpen(drawing)) {
              props.onClose();
            }
          })
        }
      >
        <span className="CloudDrawingsDialog__item-name">{drawing.name}</span>
        <span className="CloudDrawingsDialog__item-meta">
          {drawing.id === active?.id ? "Open now · " : ""}
          {formatWhen(drawing.updatedAt)} · {formatSize(drawing.size)}
        </span>
      </button>
      <select
        className="CloudDrawingsDialog__item-move"
        value=""
        disabled={busy}
        aria-label={`Move "${drawing.name}" to`}
        title="Move to another workspace"
        onChange={(event) =>
          move([drawing.id], toWorkspaceId(event.target.value))
        }
      >
        {moveOptions(drawing.workspaceId)}
      </select>
      <button
        type="button"
        className="CloudDrawingsDialog__item-action"
        disabled={busy}
        onClick={() => {
          const name = window.prompt("Rename drawing", drawing.name);
          if (name !== null && name.trim() && name !== drawing.name) {
            run(async () => {
              try {
                await props.onRename(drawing, name);
              } finally {
                await refresh();
              }
            });
          }
        }}
      >
        Rename
      </button>
      <button
        type="button"
        className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
        disabled={busy}
        onClick={() => {
          if (
            window.confirm(
              `Delete "${drawing.name}" from My drawings?${
                drawing.id === active?.id
                  ? " The canvas keeps its content but will no longer be saved."
                  : ""
              }`,
            )
          ) {
            run(async () => {
              await props.onDelete(drawing);
              await refresh();
            });
          }
        }}
      >
        Delete
      </button>
    </div>
  );

  const drawingsView = (
    <>
      {selected.size > 0 && props.workspaces !== null && (
        <div
          className="CloudDrawingsDialog__bulk"
          data-testid="cloud-drawings-bulk"
        >
          <span>{selected.size} selected</span>
          <select
            className="CloudDrawingsDialog__item-move"
            value=""
            disabled={busy}
            aria-label="Move selected drawings to"
            onChange={(event) =>
              move([...selected], toWorkspaceId(event.target.value))
            }
          >
            <option value="" disabled>
              Move to…
            </option>
            <option value={PERSONAL_VALUE}>{PERSONAL}</option>
            {targets.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="CloudDrawingsDialog__item-action"
            onClick={() => setSelected(new Set())}
          >
            Clear selection
          </button>
        </div>
      )}

      {dragging && emptyTargets.length > 0 && (
        <div className="CloudDrawingsDialog__drop-strip">
          <span>Drop on a workspace:</span>
          {emptyTargets.map((ws) => (
            <div
              key={ws.id}
              className="CloudDrawingsDialog__drop-chip"
              data-testid="cloud-drawings-drop-workspace"
              {...dropProps(ws.id)}
            >
              {ws.name}
            </div>
          ))}
        </div>
      )}

      <div
        className="CloudDrawingsDialog__list"
        aria-busy={drawings === null}
        onDragOver={(event) => dragging && event.stopPropagation()}
        onDrop={(event) => {
          if (dragging) {
            event.preventDefault();
            event.stopPropagation();
            setDragging(null);
            setDropTarget(null);
          }
        }}
      >
        {workspacesUnavailable ? (
          <div className="CloudDrawingsDialog__empty" role="alert">
            Your workspaces could not be loaded.{" "}
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              disabled={busy}
              onClick={() => run(refresh)}
            >
              Try again
            </button>
          </div>
        ) : drawings === null || props.workspaces === null ? (
          <div className="CloudDrawingsDialog__empty">Loading…</div>
        ) : (
          groups.map((group) => {
            const isCollapsed = collapsed.has(group.key);
            return (
              <section
                key={group.key}
                className="CloudDrawingsDialog__group"
                data-testid="cloud-drawings-group"
                data-group-name={group.name}
              >
                <div
                  className="CloudDrawingsDialog__group-header"
                  {...dropProps(group.key)}
                >
                  <button
                    type="button"
                    className="CloudDrawingsDialog__group-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleCollapsed(group.key)}
                  >
                    <span
                      className="CloudDrawingsDialog__chevron"
                      aria-hidden="true"
                    >
                      {isCollapsed ? "▸" : "▾"}
                    </span>
                    <span className="CloudDrawingsDialog__group-name">
                      {group.name}
                    </span>
                    <span className="CloudDrawingsDialog__group-count">
                      {group.drawings.length}
                    </span>
                  </button>
                  {!group.workspace?.deleteMode && (
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action"
                      disabled={busy}
                      onClick={() =>
                        newDrawingIn(group.workspace?.id ?? null, group.name)
                      }
                    >
                      New drawing here
                    </button>
                  )}
                </div>
                {!isCollapsed &&
                  (group.drawings.length === 0 ? (
                    <div className="CloudDrawingsDialog__empty">
                      {drawings.length === 0
                        ? "No saved drawings yet."
                        : "No drawings outside workspaces."}
                    </div>
                  ) : (
                    group.drawings.map(renderRow)
                  ))}
              </section>
            );
          })
        )}
      </div>
    </>
  );

  const workspacesView = (
    <div
      className="CloudDrawingsDialog__manage"
      data-testid="cloud-workspaces-manage"
    >
      <div className="CloudDrawingsDialog__manage-create">
        <TextField
          label="New workspace"
          value={newWorkspaceName}
          onChange={setNewWorkspaceName}
          placeholder="Workspace name"
          fullWidth
          onKeyDown={(event) => {
            if (event.key === "Enter" && !busy && newWorkspaceName.trim()) {
              run(async () => {
                await props.onCreateWorkspace(newWorkspaceName);
                setNewWorkspaceName("");
              });
            }
          }}
        />
        <FilledButton
          size="large"
          label="Create workspace"
          onClick={() =>
            newWorkspaceName.trim() &&
            run(async () => {
              await props.onCreateWorkspace(newWorkspaceName);
              setNewWorkspaceName("");
            })
          }
        />
      </div>
      {workspaces.length === 0 ? (
        <div className="CloudDrawingsDialog__empty">
          No workspaces yet. Drawings outside workspaces are listed under
          Personal.
        </div>
      ) : (
        workspaces.map((ws) => {
          const count = countIn(ws.id);
          return (
            <div key={ws.id} className="CloudDrawingsDialog__workspace">
              <div
                className="CloudDrawingsDialog__item"
                data-testid="cloud-workspace-item"
                data-workspace-name={ws.name}
              >
                <div className="CloudDrawingsDialog__workspace-text">
                  <span className="CloudDrawingsDialog__item-name">
                    {ws.name}
                  </span>
                  <span className="CloudDrawingsDialog__item-meta">
                    {ws.deleteMode
                      ? "Deleting didn't finish"
                      : plural(count, "drawing")}
                  </span>
                </div>
                {ws.deleteMode ? (
                  <button
                    type="button"
                    className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
                    disabled={busy}
                    onClick={() => deleteWorkspace(ws)}
                  >
                    Finish deleting
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action"
                      disabled={busy}
                      onClick={() => newDrawingIn(ws.id, ws.name)}
                    >
                      New drawing here
                    </button>
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action"
                      disabled={busy}
                      onClick={() => {
                        const name = window.prompt("Rename workspace", ws.name);
                        if (name !== null && name.trim() && name !== ws.name) {
                          run(() => props.onRenameWorkspace(ws, name));
                        }
                      }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
                      disabled={busy}
                      onClick={() => deleteWorkspace(ws)}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
              {confirmDelete?.id === ws.id && (
                <div
                  className="CloudDrawingsDialog__confirm"
                  role="group"
                  aria-label={`Delete "${ws.name}"`}
                  data-testid="cloud-workspace-delete-choice"
                >
                  <div>
                    "{ws.name}" contains {plural(count, "drawing")}. What should
                    happen to {count === 1 ? "it" : "them"}?
                  </div>
                  <div className="CloudDrawingsDialog__actions">
                    <FilledButton
                      size="medium"
                      variant="outlined"
                      label="Move drawings to Personal"
                      onClick={() =>
                        run(async () => {
                          setConfirmDelete(null);
                          try {
                            await props.onDeleteWorkspace(ws, "unassign");
                          } finally {
                            await refresh();
                          }
                        })
                      }
                    />
                    <FilledButton
                      size="medium"
                      variant="outlined"
                      color="danger"
                      label="Delete the drawings too"
                      onClick={() => {
                        if (
                          window.confirm(
                            `Permanently delete "${ws.name}" and its ${plural(
                              count,
                              "drawing",
                            )}? This can't be undone here.`,
                          )
                        ) {
                          run(async () => {
                            setConfirmDelete(null);
                            try {
                              await props.onDeleteWorkspace(ws, "delete");
                            } finally {
                              await refresh();
                            }
                          });
                        }
                      }}
                    />
                    <FilledButton
                      size="medium"
                      variant="outlined"
                      color="muted"
                      label="Cancel"
                      onClick={() => setConfirmDelete(null)}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );

  return (
    <Dialog
      className="CloudDrawingsDialog"
      size="regular"
      onCloseRequest={props.onClose}
      title="My drawings"
    >
      <p className="CloudDrawingsDialog__intro">
        Drawings saved here are stored in your organisation's Azure storage,
        visible only to you, and available from any browser you sign in from.
        While a drawing is open, changes are saved automatically.
      </p>

      {active && (
        <div
          className={clsx("CloudDrawingsDialog__current", {
            "CloudDrawingsDialog__current--problem":
              saveState.kind === "error" || saveState.kind === "conflict",
          })}
          data-testid="cloud-drawings-current"
        >
          <div className="CloudDrawingsDialog__current-text">
            <span className="CloudDrawingsDialog__icon">{cloudIcon}</span>
            <span>
              Saving to{" "}
              <strong>
                {activeLocation ? `${activeLocation} / ` : ""}
                {active.name}
              </strong>
              {" · "}
              <span className="CloudDrawingsDialog__status">{status}</span>
            </span>
          </div>
          {"message" in saveState && (
            <div className="CloudDrawingsDialog__message">
              {saveState.message}
            </div>
          )}
          <div className="CloudDrawingsDialog__actions">
            {saveState.kind === "conflict" ? (
              <>
                <FilledButton
                  size="medium"
                  variant="outlined"
                  label="Keep my version"
                  onClick={() =>
                    run(async () => {
                      await props.onResolveConflict("overwrite", "");
                      await refresh();
                    })
                  }
                />
                <FilledButton
                  size="medium"
                  variant="outlined"
                  label="Load saved version"
                  onClick={() =>
                    run(async () => {
                      await props.onResolveConflict("reload", "");
                      props.onClose();
                    })
                  }
                />
                <FilledButton
                  size="medium"
                  variant="outlined"
                  label="Save mine as a copy"
                  onClick={() =>
                    run(async () => {
                      await props.onResolveConflict(
                        "copy",
                        `${active.name} (copy)`,
                      );
                      await refresh();
                    })
                  }
                />
              </>
            ) : (
              <>
                {saveState.kind === "error" && (
                  <FilledButton
                    size="medium"
                    variant="outlined"
                    label="Retry now"
                    onClick={() =>
                      run(async () => {
                        await props.onRetry();
                        await refresh();
                      })
                    }
                  />
                )}
                <FilledButton
                  size="medium"
                  variant="outlined"
                  color="muted"
                  label="Stop saving to this drawing"
                  onClick={() => props.onDetach()}
                />
              </>
            )}
          </div>
        </div>
      )}

      <div className="CloudDrawingsDialog__save">
        <div className="CloudDrawingsDialog__save-fields">
          <TextField
            label={active ? "Save a copy as" : "Save the current canvas as"}
            value={newName}
            onChange={setNewName}
            placeholder={DEFAULT_NAME}
            fullWidth
            onKeyDown={(event) => {
              if (event.key === "Enter" && !busy) {
                saveAsNew();
              }
            }}
          />
          <label className="CloudDrawingsDialog__save-target">
            <span>in</span>
            <select
              value={effectiveSaveTarget}
              disabled={busy}
              aria-label="Save in workspace"
              onChange={(event) => setSaveTarget(event.target.value)}
            >
              <option value={PERSONAL_VALUE}>{PERSONAL}</option>
              {targets.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="CloudDrawingsDialog__save-buttons">
          <FilledButton
            size="large"
            label={active ? "Save copy" : "Save to My drawings"}
            onClick={saveAsNew}
          />
          <FilledButton
            size="large"
            variant="outlined"
            label="New blank drawing"
            onClick={() =>
              run(async () => {
                if (await props.onStartBlank()) {
                  props.onClose();
                }
              })
            }
          />
        </div>
      </div>

      {error && (
        <div className="CloudDrawingsDialog__error" role="alert">
          {error}
        </div>
      )}

      <div className="CloudDrawingsDialog__toolbar">
        <span className="CloudDrawingsDialog__toolbar-title">
          {view === "drawings" ? "Drawings" : "Workspaces"}
        </span>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action"
          onClick={() => {
            setConfirmDelete(null);
            setView(view === "drawings" ? "workspaces" : "drawings");
          }}
        >
          {view === "drawings" ? "Manage workspaces" : "Back to drawings"}
        </button>
      </div>

      {view === "drawings" ? drawingsView : workspacesView}
    </Dialog>
  );
};
