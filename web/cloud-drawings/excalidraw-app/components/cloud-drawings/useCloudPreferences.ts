// Hook + serialized sync engine for per-user cloud-synced Excalidraw editor
// preferences (/api/v2/me/preferences). Handles startup gating against
// Excalidraw's async initializeScene(), user-switch cleanup, programmatic
// scene-load suppression, cross-tab & cross-device sync, 412 field merging,
// keepalive unload flushes, and terminal sign-out gating.

import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { useCallback, useEffect, useMemo, useRef } from "react";

import type { Theme } from "@excalidraw/element/types";
import type {
  AppState,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import {
  CloudDrawingsError,
  getCurrentUser,
  loadActiveCloudDrawing,
} from "../../data/cloudDrawings";
import {
  applyPreferencesPatch,
  buildAppStatePatchFromPreferences,
  bumpPreferencesRevision,
  clearPreferencesLocalStorage,
  CloudPreferencesError,
  DEFAULT_RESET_APP_STATE,
  defaultPreferencesSyncMeta,
  diffEditorPreferences,
  doesPendingPreferencesKeepaliveMatch,
  extractEditorPreferences,
  getCloudPreferences,
  hashPreferencesPayload,
  isEmptyPreferencesPatch,
  loadPreferencesSyncMeta,
  mergePreferencesPatch,
  PREFERENCES_REVISION_STORAGE_KEY,
  putCloudPreferences,
  readPreferencesRevision,
  savePreferencesSyncMeta,
  serializeEditorPreferences,
  subtractSentPatch,
} from "../../data/cloudPreferences";

import { hasVisibleElements } from "./cloudDrawingsHelpers";

import type {
  EditorPreferences,
  FullEditorPreferences,
  PreferencesPatch,
  PreferencesSyncMeta,
  ThemeMode,
} from "../../data/cloudPreferences";

const FLUSH_DEBOUNCE_MS = 800;
const VISIBILITY_CHECK_THROTTLE_MS = 30_000;
const MAX_CONFLICT_RETRIES = 3;
const STARTUP_WAIT_MAX_MS = 5_000;
const STARTUP_POLL_MS = 50;
const WEB_LOCK_NAME = "excalidraw-azure-preferences-sync";

export type CloudPreferencesBridge = {
  onBeforeProgrammaticSceneChange: () => void;
  onAfterSceneLoaded: () => void;
  onAfterResetScene: () => void;
  flushNow: () => Promise<boolean>;
  hasPendingChanges: () => boolean;
  beginSignOut: () => void;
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

export const useCloudPreferences = ({
  excalidrawAPI,
  appTheme,
  setAppTheme,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI;
  appTheme: Theme | "system";
  setAppTheme: (theme: Theme | "system") => void;
}): CloudPreferencesBridge => {
  const apiRef = useRef(excalidrawAPI);
  apiRef.current = excalidrawAPI;
  const appThemeRef = useRef<ThemeMode>(appTheme);
  appThemeRef.current = appTheme;
  const setAppThemeRef = useRef(setAppTheme);
  setAppThemeRef.current = setAppTheme;

  const signedOutRef = useRef(false);
  const startupReadyRef = useRef(false);
  const verifiedUserIdRef = useRef<string | null>(null);
  const needsInitialReconcileRef = useRef(true);
  const nonRetryableErrorRef = useRef(false);
  const programmaticDepthRef = useRef(0);
  const wasLoadingRef = useRef(false);
  const expectedRemoteThemeRef = useRef<ThemeMode | null>(null);
  const pendingReleasesRef = useRef<
    Array<{ raf: number; timer: number | null }>
  >([]);
  const remoteBaseRef = useRef<EditorPreferences>({});
  const etagRef = useRef<string | null>(null);
  const pendingPatchRef = useRef<PreferencesPatch>({});
  const seqRef = useRef(0);
  const lastObservedRef = useRef<FullEditorPreferences | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const inFlightFlushRef = useRef<Promise<boolean> | null>(null);
  const inFlightFlushKeepaliveRef = useRef(false);
  const inFlightFlushSeqRef = useRef(-1);
  const inFlightReconcileRef = useRef<Promise<void> | null>(null);
  const reconcileAgainRef = useRef(false);
  const reflushRequestedRef = useRef(false);
  const reflushKeepaliveRef = useRef(false);
  const lastKnownRevisionRef = useRef<string | null>(readPreferencesRevision());
  const lastVisibilityCheckAtRef = useRef(0);

  const clearFlushTimer = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  const persistMeta = useCallback(
    (
      overrides?: Partial<
        Pick<PreferencesSyncMeta, "initialized" | "pendingKeepalive">
      >,
    ) => {
      if (signedOutRef.current || !verifiedUserIdRef.current) {
        return;
      }
      const existing = loadPreferencesSyncMeta();
      const preserveSiblingPending =
        isEmptyPreferencesPatch(pendingPatchRef.current) &&
        existing?.userId === verifiedUserIdRef.current &&
        existing.seq > seqRef.current &&
        !isEmptyPreferencesPatch(existing.pendingPatch);
      const meta: PreferencesSyncMeta = {
        userId: verifiedUserIdRef.current,
        initialized:
          overrides?.initialized ??
          (!needsInitialReconcileRef.current || Boolean(existing?.initialized)),
        etag: etagRef.current,
        pendingPatch: preserveSiblingPending
          ? existing.pendingPatch
          : pendingPatchRef.current,
        seq: preserveSiblingPending ? existing.seq : seqRef.current,
        pendingKeepalive:
          overrides?.pendingKeepalive !== undefined
            ? overrides.pendingKeepalive
            : existing?.pendingKeepalive ?? null,
      };
      savePreferencesSyncMeta(meta);
    },
    [],
  );

  const snapshotAppStateOnly = useCallback((): FullEditorPreferences => {
    const prevTheme = lastObservedRef.current?.themeMode ?? appThemeRef.current;
    return extractEditorPreferences(apiRef.current.getAppState(), prevTheme);
  }, []);

  const snapshotCurrent = useCallback((): FullEditorPreferences => {
    const theme = expectedRemoteThemeRef.current ?? appThemeRef.current;
    return extractEditorPreferences(apiRef.current.getAppState(), theme);
  }, []);

  const scheduleProgrammaticRelease = useCallback(
    (rebaseline: boolean) => {
      const handle: { raf: number; timer: number | null } = {
        raf: 0,
        timer: null,
      };
      handle.raf = window.requestAnimationFrame(() => {
        handle.timer = window.setTimeout(() => {
          pendingReleasesRef.current = pendingReleasesRef.current.filter(
            (h) => h !== handle,
          );
          programmaticDepthRef.current = Math.max(
            0,
            programmaticDepthRef.current - 1,
          );
          if (
            rebaseline &&
            programmaticDepthRef.current === 0 &&
            startupReadyRef.current &&
            !signedOutRef.current
          ) {
            lastObservedRef.current = snapshotAppStateOnly();
          }
        }, 0);
      });
      pendingReleasesRef.current.push(handle);
    },
    [snapshotAppStateOnly],
  );

  const applyRemoteToEditor = useCallback(
    (
      remote: EditorPreferences,
      opts: { includeGridGeometry: boolean; pendingPatch: PreferencesPatch },
    ) => {
      if (signedOutRef.current) {
        return;
      }
      if (
        remote.themeMode !== undefined &&
        opts.pendingPatch.themeMode === undefined &&
        appThemeRef.current !== remote.themeMode
      ) {
        // Track expected remote theme until React commits the prop update so
        // unrelated re-renders cannot diff stale appTheme and revert remote.
        expectedRemoteThemeRef.current = remote.themeMode;
        const base = lastObservedRef.current ?? snapshotCurrent();
        lastObservedRef.current = { ...base, themeMode: remote.themeMode };
        setAppThemeRef.current(remote.themeMode);
      }
      const appStatePatch = buildAppStatePatchFromPreferences(remote, opts);
      if (Object.keys(appStatePatch).length > 0) {
        programmaticDepthRef.current += 1;
        const baseTheme =
          expectedRemoteThemeRef.current ??
          lastObservedRef.current?.themeMode ??
          appThemeRef.current;
        lastObservedRef.current = extractEditorPreferences(
          { ...apiRef.current.getAppState(), ...appStatePatch },
          baseTheme,
        );
        try {
          apiRef.current.updateScene({
            // Only defined preference keys are populated on appStatePatch.
            appState: appStatePatch as Pick<
              AppState,
              keyof typeof appStatePatch
            >,
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        } finally {
          scheduleProgrammaticRelease(true);
        }
      } else if (lastObservedRef.current === null) {
        lastObservedRef.current = snapshotCurrent();
      }
    },
    [scheduleProgrammaticRelease, snapshotCurrent],
  );

  const flushRef = useRef<(opts?: { keepalive?: boolean }) => Promise<boolean>>(
    async () => true,
  );

  const scheduleFlush = useCallback(() => {
    if (
      signedOutRef.current ||
      nonRetryableErrorRef.current ||
      isEmptyPreferencesPatch(pendingPatchRef.current)
    ) {
      return;
    }
    clearFlushTimer();
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      void flushRef.current();
    }, FLUSH_DEBOUNCE_MS);
  }, [clearFlushTimer]);

  const flushNow = useCallback(
    async (opts?: { keepalive?: boolean }): Promise<boolean> => {
      const keepalive = Boolean(opts?.keepalive);
      clearFlushTimer();
      if (signedOutRef.current) {
        return false;
      }
      if (isEmptyPreferencesPatch(pendingPatchRef.current)) {
        return true;
      }
      if (
        !verifiedUserIdRef.current ||
        needsInitialReconcileRef.current ||
        nonRetryableErrorRef.current
      ) {
        return false;
      }
      if (inFlightFlushRef.current) {
        reflushRequestedRef.current = true;
        if (keepalive) {
          reflushKeepaliveRef.current = true;
        }
        return inFlightFlushRef.current;
      }

      inFlightFlushKeepaliveRef.current = keepalive;
      inFlightFlushSeqRef.current = seqRef.current;
      const run = (async (): Promise<boolean> => {
        try {
          return await withCrossTabLock(keepalive, async () => {
            for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
              if (signedOutRef.current) {
                return false;
              }
              const sentPatch = pendingPatchRef.current;
              if (isEmptyPreferencesPatch(sentPatch)) {
                return true;
              }
              const base = remoteBaseRef.current;
              const etag = etagRef.current;
              const payloadPrefs = applyPreferencesPatch(base, sentPatch);
              const serialized = serializeEditorPreferences(payloadPrefs);
              const hashInfo = hashPreferencesPayload(serialized);
              if (keepalive) {
                persistMeta({
                  pendingKeepalive: {
                    baseEtag: etag,
                    byteLength: hashInfo.byteLength,
                    hash: hashInfo.hash,
                  },
                });
              }
              try {
                const concurrency =
                  etag !== null ? { etag } : { ifNoneMatch: "*" as const };
                const res = await putCloudPreferences(
                  payloadPrefs,
                  concurrency,
                  { keepalive, serialized },
                );
                if (signedOutRef.current) {
                  return false;
                }
                remoteBaseRef.current = res.preferences;
                etagRef.current = res.etag;
                pendingPatchRef.current = subtractSentPatch(
                  pendingPatchRef.current,
                  sentPatch,
                );
                persistMeta({ pendingKeepalive: null });
                lastKnownRevisionRef.current = bumpPreferencesRevision();
                if (!isEmptyPreferencesPatch(pendingPatchRef.current)) {
                  scheduleFlush();
                }
                return true;
              } catch (err) {
                if (signedOutRef.current) {
                  return false;
                }
                if (err instanceof CloudPreferencesError && err.isConflict) {
                  persistMeta({ pendingKeepalive: null });
                  if (attempt === MAX_CONFLICT_RETRIES) {
                    return false;
                  }
                  let fetched;
                  try {
                    fetched = await getCloudPreferences();
                  } catch {
                    return false;
                  }
                  if (signedOutRef.current) {
                    return false;
                  }
                  if (fetched === null) {
                    remoteBaseRef.current = {};
                    etagRef.current = null;
                  } else {
                    remoteBaseRef.current = fetched.preferences;
                    etagRef.current = fetched.etag;
                    applyRemoteToEditor(fetched.preferences, {
                      includeGridGeometry: false,
                      pendingPatch: pendingPatchRef.current,
                    });
                  }
                  persistMeta();
                  continue;
                }
                if (
                  err instanceof CloudPreferencesError &&
                  (err.isBadRequest || err.isSignedOut || err.isTooLarge)
                ) {
                  nonRetryableErrorRef.current = true;
                  persistMeta({ pendingKeepalive: null });
                  return false;
                }
                // Offline/5xx: keep pendingPatch persisted for next online/visible retry.
                persistMeta();
                return false;
              }
            }
            return false;
          });
        } finally {
          inFlightFlushRef.current = null;
          inFlightFlushKeepaliveRef.current = false;
          inFlightFlushSeqRef.current = -1;
          if (reflushRequestedRef.current && !signedOutRef.current) {
            const nextKeepalive = reflushKeepaliveRef.current;
            reflushRequestedRef.current = false;
            reflushKeepaliveRef.current = false;
            void flushRef.current({ keepalive: nextKeepalive });
          }
        }
      })();
      inFlightFlushRef.current = run;
      return run;
    },
    [applyRemoteToEditor, clearFlushTimer, persistMeta, scheduleFlush],
  );

  flushRef.current = flushNow;

  const reconcileRef = useRef<(isStartup: boolean) => Promise<void>>(
    async () => undefined,
  );

  const reconcileRemote = useCallback(
    async (isStartup: boolean): Promise<void> => {
      if (signedOutRef.current) {
        return;
      }
      if (inFlightReconcileRef.current) {
        reconcileAgainRef.current = true;
        return inFlightReconcileRef.current;
      }
      const run = (async () => {
        try {
          let userId = verifiedUserIdRef.current;
          if (!userId) {
            try {
              const user = await getCurrentUser();
              userId = user.id;
            } catch (err) {
              if (signedOutRef.current) {
                return;
              }
              if (err instanceof CloudDrawingsError && err.isSignedOut) {
                needsInitialReconcileRef.current = true;
                nonRetryableErrorRef.current = true;
              }
              return;
            }
          }
          if (signedOutRef.current) {
            return;
          }
          let userSwitched = false;
          let meta = loadPreferencesSyncMeta();
          if (meta?.userId && meta.userId !== userId) {
            clearPreferencesLocalStorage();
            pendingPatchRef.current = {};
            remoteBaseRef.current = {};
            etagRef.current = null;
            meta = null;
            userSwitched = true;
          }
          verifiedUserIdRef.current = userId;

          let remote;
          try {
            remote = await getCloudPreferences();
          } catch (err) {
            if (signedOutRef.current) {
              return;
            }
            if (err instanceof CloudPreferencesError && err.isSignedOut) {
              needsInitialReconcileRef.current = true;
              nonRetryableErrorRef.current = true;
              return;
            }
            // Persist userId so a future account switch wipes local theme/state.
            const baseMeta =
              meta && meta.userId === userId
                ? meta
                : defaultPreferencesSyncMeta(userId);
            savePreferencesSyncMeta({
              ...baseMeta,
              userId,
              pendingPatch: !isEmptyPreferencesPatch(pendingPatchRef.current)
                ? mergePreferencesPatch(
                    baseMeta.pendingPatch,
                    pendingPatchRef.current,
                  )
                : baseMeta.pendingPatch,
              seq: Math.max(baseMeta.seq, seqRef.current),
            });
            return;
          }
          if (signedOutRef.current) {
            return;
          }

          needsInitialReconcileRef.current = false;
          nonRetryableErrorRef.current = false;

          // Only merge persisted meta.pendingPatch when pendingKeepalive did
          // NOT match remote, and never wipe live edits made during GET.
          const keepaliveMatched = Boolean(
            meta?.pendingKeepalive &&
              remote &&
              doesPendingPreferencesKeepaliveMatch(
                meta.pendingKeepalive,
                remote,
              ),
          );
          if (
            !keepaliveMatched &&
            isStartup &&
            meta &&
            !isEmptyPreferencesPatch(meta.pendingPatch)
          ) {
            pendingPatchRef.current = mergePreferencesPatch(
              meta.pendingPatch,
              pendingPatchRef.current,
            );
            seqRef.current = Math.max(seqRef.current, meta.seq);
          }

          const hasActiveScene =
            hasVisibleElements(
              apiRef.current.getSceneElementsIncludingDeleted(),
            ) || loadActiveCloudDrawing() !== null;
          const includeGridGeometry = isStartup ? !hasActiveScene : false;

          if (remote) {
            remoteBaseRef.current = remote.preferences;
            etagRef.current = remote.etag;
            applyRemoteToEditor(remote.preferences, {
              includeGridGeometry,
              pendingPatch: pendingPatchRef.current,
            });
          } else {
            remoteBaseRef.current = {};
            etagRef.current = null;
            if (userSwitched) {
              applyRemoteToEditor(
                {
                  themeMode: "light",
                  gridModeEnabled: DEFAULT_RESET_APP_STATE.gridModeEnabled,
                  gridSize: DEFAULT_RESET_APP_STATE.gridSize,
                  gridStep: DEFAULT_RESET_APP_STATE.gridStep,
                  defaultElementStyles: {
                    strokeColor: DEFAULT_RESET_APP_STATE.currentItemStrokeColor,
                    backgroundColor:
                      DEFAULT_RESET_APP_STATE.currentItemBackgroundColor,
                    fillStyle: DEFAULT_RESET_APP_STATE.currentItemFillStyle,
                    strokeWidth: DEFAULT_RESET_APP_STATE.currentItemStrokeWidth,
                    strokeStyle: DEFAULT_RESET_APP_STATE.currentItemStrokeStyle,
                    roughness: DEFAULT_RESET_APP_STATE.currentItemRoughness,
                    fontFamily: DEFAULT_RESET_APP_STATE.currentItemFontFamily,
                    opacity: DEFAULT_RESET_APP_STATE.currentItemOpacity,
                  },
                },
                { includeGridGeometry: true, pendingPatch: {} },
              );
            } else {
              lastObservedRef.current = snapshotCurrent();
            }
          }

          persistMeta({ initialized: true, pendingKeepalive: null });
          lastKnownRevisionRef.current = readPreferencesRevision();
          if (!isEmptyPreferencesPatch(pendingPatchRef.current)) {
            scheduleFlush();
          }
        } finally {
          inFlightReconcileRef.current = null;
          if (reconcileAgainRef.current && !signedOutRef.current) {
            reconcileAgainRef.current = false;
            void reconcileRef.current(false);
          }
        }
      })();
      inFlightReconcileRef.current = run;
      return run;
    },
    [applyRemoteToEditor, persistMeta, scheduleFlush, snapshotCurrent],
  );

  reconcileRef.current = reconcileRemote;

  const commitDiff = useCallback(
    (diff: PreferencesPatch) => {
      if (isEmptyPreferencesPatch(diff)) {
        return;
      }
      pendingPatchRef.current = mergePreferencesPatch(
        pendingPatchRef.current,
        diff,
      );
      seqRef.current += 1;
      persistMeta();
      scheduleFlush();
    },
    [persistMeta, scheduleFlush],
  );

  const recordAppStateChange = useCallback(
    (isLoading: boolean) => {
      if (signedOutRef.current || !startupReadyRef.current) {
        return;
      }
      if (isLoading) {
        wasLoadingRef.current = true;
        return;
      }
      if (wasLoadingRef.current) {
        wasLoadingRef.current = false;
        lastObservedRef.current = snapshotAppStateOnly();
        return;
      }
      if (programmaticDepthRef.current > 0) {
        return;
      }
      const current = snapshotAppStateOnly();
      const prev = lastObservedRef.current;
      lastObservedRef.current = current;
      if (!prev) {
        return;
      }
      commitDiff(diffEditorPreferences(prev, current));
    },
    [commitDiff, snapshotAppStateOnly],
  );

  // Startup gate: wait until Excalidraw's async initializeScene() finishes
  // (`isLoading === false`) so excalidraw-state never races or overwrites
  // fetched cloud preferences.
  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | null = null;
    const startedAt = Date.now();

    const begin = () => {
      if (cancelled || startupReadyRef.current || signedOutRef.current) {
        return;
      }
      startupReadyRef.current = true;
      lastObservedRef.current = snapshotCurrent();
      void reconcileRemote(true);
    };

    const checkReady = () => {
      if (cancelled || startupReadyRef.current) {
        return;
      }
      if (
        !apiRef.current.getAppState().isLoading ||
        Date.now() - startedAt >= STARTUP_WAIT_MAX_MS
      ) {
        begin();
        return;
      }
      pollTimer = window.setTimeout(checkReady, STARTUP_POLL_MS);
    };

    checkReady();
    const unsub = excalidrawAPI.onChange((_, appState) => {
      if (!startupReadyRef.current) {
        if (!appState.isLoading) {
          if (pollTimer !== null) {
            window.clearTimeout(pollTimer);
            pollTimer = null;
          }
          begin();
        }
        return;
      }
      recordAppStateChange(Boolean(appState.isLoading));
    });

    return () => {
      cancelled = true;
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
      }
      unsub();
    };
  }, [excalidrawAPI, reconcileRemote, recordAppStateChange, snapshotCurrent]);

  // Track theme mode independently of programmaticDepthRef / appState updates.
  useEffect(() => {
    if (signedOutRef.current || !startupReadyRef.current) {
      return;
    }
    if (expectedRemoteThemeRef.current !== null) {
      if (appTheme === expectedRemoteThemeRef.current) {
        expectedRemoteThemeRef.current = null;
      }
      return;
    }
    const prev = lastObservedRef.current;
    if (!prev) {
      lastObservedRef.current = extractEditorPreferences(
        apiRef.current.getAppState(),
        appTheme,
      );
      return;
    }
    if (prev.themeMode === appTheme) {
      return;
    }
    lastObservedRef.current = { ...prev, themeMode: appTheme };
    commitDiff({ themeMode: appTheme });
  }, [appTheme, commitDiff]);

  // Cross-tab sync (`storage`), cross-device sync (throttled visible/focus),
  // reconnect retry (`online`), and unload keepalive flush.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (
        signedOutRef.current ||
        event.key !== PREFERENCES_REVISION_STORAGE_KEY ||
        !event.newValue ||
        event.newValue === lastKnownRevisionRef.current
      ) {
        return;
      }
      lastKnownRevisionRef.current = event.newValue;
      if (startupReadyRef.current) {
        void reconcileRemote(false);
      }
    };

    const checkIfVisible = () => {
      if (
        signedOutRef.current ||
        nonRetryableErrorRef.current ||
        document.hidden ||
        !startupReadyRef.current
      ) {
        return;
      }
      const now = Date.now();
      if (
        now - lastVisibilityCheckAtRef.current <
        VISIBILITY_CHECK_THROTTLE_MS
      ) {
        return;
      }
      lastVisibilityCheckAtRef.current = now;
      if (!isEmptyPreferencesPatch(pendingPatchRef.current)) {
        if (needsInitialReconcileRef.current) {
          void reconcileRemote(true);
        } else {
          void flushRef.current();
        }
      } else {
        void reconcileRemote(false);
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (
          !signedOutRef.current &&
          !isEmptyPreferencesPatch(pendingPatchRef.current)
        ) {
          void flushRef.current({ keepalive: true });
        }
      } else {
        checkIfVisible();
      }
    };

    const onPageHide = () => {
      if (
        signedOutRef.current ||
        isEmptyPreferencesPatch(pendingPatchRef.current)
      ) {
        return;
      }
      if (
        inFlightFlushRef.current &&
        inFlightFlushKeepaliveRef.current &&
        inFlightFlushSeqRef.current === seqRef.current
      ) {
        return;
      }
      void flushRef.current({ keepalive: true });
    };

    const onOnline = () => {
      if (
        signedOutRef.current ||
        nonRetryableErrorRef.current ||
        !startupReadyRef.current
      ) {
        return;
      }
      if (needsInitialReconcileRef.current) {
        void reconcileRemote(true);
      } else if (!isEmptyPreferencesPatch(pendingPatchRef.current)) {
        void flushRef.current();
      }
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", checkIfVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", checkIfVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
      clearFlushTimer();
      for (const h of pendingReleasesRef.current) {
        window.cancelAnimationFrame(h.raf);
        if (h.timer !== null) {
          window.clearTimeout(h.timer);
        }
      }
      pendingReleasesRef.current = [];
    };
  }, [clearFlushTimer, reconcileRemote]);

  return useMemo<CloudPreferencesBridge>(
    () => ({
      onBeforeProgrammaticSceneChange: () => {
        programmaticDepthRef.current += 1;
      },
      onAfterSceneLoaded: () => {
        scheduleProgrammaticRelease(true);
      },
      onAfterResetScene: () => {
        try {
          if (startupReadyRef.current && !signedOutRef.current) {
            const effective = applyPreferencesPatch(
              remoteBaseRef.current,
              pendingPatchRef.current,
            );
            const appStatePatch = buildAppStatePatchFromPreferences(effective, {
              includeGridGeometry: true,
            });
            if (Object.keys(appStatePatch).length > 0) {
              apiRef.current.updateScene({
                // Only defined preference keys are populated on appStatePatch.
                appState: appStatePatch as Pick<
                  AppState,
                  keyof typeof appStatePatch
                >,
                captureUpdate: CaptureUpdateAction.NEVER,
              });
            }
          }
        } finally {
          scheduleProgrammaticRelease(true);
        }
      },
      flushNow: () => flushRef.current(),
      hasPendingChanges: () =>
        !isEmptyPreferencesPatch(pendingPatchRef.current),
      beginSignOut: () => {
        signedOutRef.current = true;
        clearFlushTimer();
      },
    }),
    [clearFlushTimer, scheduleProgrammaticRelease],
  );
};
