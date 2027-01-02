import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyPreferencesPatch,
  buildAppStatePatchFromPreferences,
  clearPreferencesLocalStorage,
  DEFAULT_RESET_APP_STATE,
  diffEditorPreferences,
  doesPendingPreferencesKeepaliveMatch,
  extractEditorPreferences,
  hashPreferencesPayload,
  isEmptyPreferencesPatch,
  loadPreferencesSyncMeta,
  LOCAL_STORAGE_THEME_KEY,
  mergePreferencesPatch,
  PREFERENCES_REVISION_STORAGE_KEY,
  PREFERENCES_SYNC_META_KEY,
  preferencesEqual,
  sanitizeEditorPreferences,
  savePreferencesSyncMeta,
  serializeEditorPreferences,
  subtractSentPatch,
} from "./cloudPreferences";

const baseSnapshot = () =>
  extractEditorPreferences(DEFAULT_RESET_APP_STATE, "light");

const createMemoryLocalStorage = () => {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
};

describe("cloudPreferences pure helpers", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryLocalStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sanitizes valid fields, drops invalid values, and ignores unknown future keys", () => {
    const clean = sanitizeEditorPreferences({
      version: 1,
      futureFlag: true,
      themeMode: "system",
      gridModeEnabled: true,
      gridSize: 24,
      gridStep: 4,
      defaultElementStyles: {
        strokeColor: "#1971c2",
        backgroundColor: "transparent",
        fillStyle: "cross-hatch",
        strokeWidth: 4,
        strokeStyle: "dotted",
        roughness: 0,
        fontFamily: 6,
        opacity: 75,
        futureStyle: "neon",
      },
    });
    expect(clean).toEqual({
      version: 1,
      themeMode: "system",
      gridModeEnabled: true,
      gridSize: 24,
      gridStep: 4,
      defaultElementStyles: {
        strokeColor: "#1971c2",
        backgroundColor: "transparent",
        fillStyle: "cross-hatch",
        strokeWidth: 4,
        strokeStyle: "dotted",
        roughness: 0,
        fontFamily: 6,
        opacity: 75,
      },
    });

    const invalid = sanitizeEditorPreferences({
      version: 99,
      themeMode: "auto",
      gridModeEnabled: "yes",
      gridSize: 500,
      gridStep: 0,
      defaultElementStyles: {
        strokeColor: "url(https://evil.example/x)",
        fillStyle: "dots",
        strokeWidth: 0,
        strokeStyle: "wavy",
        roughness: 3,
        fontFamily: 4,
        opacity: 101,
      },
    });
    expect(invalid).toEqual({});
  });

  it("extracts defaults and computes sparse diffs including style sub-keys", () => {
    const a = baseSnapshot();
    const b = extractEditorPreferences(
      {
        ...DEFAULT_RESET_APP_STATE,
        gridModeEnabled: true,
        currentItemStrokeColor: "#e03131",
      },
      "dark",
    );
    expect(isEmptyPreferencesPatch(diffEditorPreferences(a, a))).toBe(true);
    const diff = diffEditorPreferences(a, b);
    expect(diff).toEqual({
      themeMode: "dark",
      gridModeEnabled: true,
      defaultElementStyles: { strokeColor: "#e03131" },
    });
    expect(isEmptyPreferencesPatch(diff)).toBe(false);
  });

  it("merges and applies sparse patches without leaking empty defaultElementStyles", () => {
    const merged = mergePreferencesPatch(
      {
        themeMode: "dark",
        defaultElementStyles: { strokeColor: "#1971c2" },
      },
      {
        gridModeEnabled: true,
        defaultElementStyles: { opacity: 50 },
      },
    );
    expect(merged).toEqual({
      themeMode: "dark",
      gridModeEnabled: true,
      defaultElementStyles: { strokeColor: "#1971c2", opacity: 50 },
    });

    const applied = applyPreferencesPatch(
      { version: 1, themeMode: "light" },
      { themeMode: "system" },
    );
    expect(applied).toEqual({ version: 1, themeMode: "system" });
    expect("defaultElementStyles" in applied).toBe(false);
  });

  it("subtracts only sent fields that did not change while in flight", () => {
    const sent = {
      themeMode: "dark" as const,
      gridModeEnabled: true,
      defaultElementStyles: { strokeColor: "#1971c2", opacity: 80 },
    };
    const current = {
      themeMode: "system" as const, // changed mid-flight -> must keep
      gridModeEnabled: true, // matches sent -> clear
      defaultElementStyles: {
        strokeColor: "#1971c2", // matches sent -> clear
        opacity: 40, // changed mid-flight -> must keep
        roughness: 0, // added mid-flight -> must keep
      },
    };
    expect(subtractSentPatch(current, sent)).toEqual({
      themeMode: "system",
      defaultElementStyles: { opacity: 40, roughness: 0 },
    });
  });

  it("builds appState patch excluding grid geometry when loaded scene is active and skipping dirty fields", () => {
    const prefs = {
      version: 1 as const,
      themeMode: "dark" as const,
      gridModeEnabled: true,
      gridSize: 32,
      gridStep: 8,
      defaultElementStyles: {
        strokeColor: "#1971c2",
        opacity: 60,
      },
    };
    const activeScenePatch = buildAppStatePatchFromPreferences(prefs, {
      includeGridGeometry: false,
      pendingPatch: { defaultElementStyles: { opacity: 90 } },
    });
    expect(activeScenePatch).toEqual({
      gridModeEnabled: true,
      currentItemStrokeColor: "#1971c2",
    });

    const blankCanvasPatch = buildAppStatePatchFromPreferences(prefs, {
      includeGridGeometry: true,
    });
    expect(blankCanvasPatch).toEqual({
      gridModeEnabled: true,
      gridSize: 32,
      gridStep: 8,
      currentItemStrokeColor: "#1971c2",
      currentItemOpacity: 60,
    });
  });

  it("compares preferences semantically", () => {
    expect(
      preferencesEqual(
        { themeMode: "dark", defaultElementStyles: { strokeColor: "#000" } },
        { themeMode: "dark", defaultElementStyles: { strokeColor: "#000" } },
      ),
    ).toBe(true);
    expect(
      preferencesEqual(
        { themeMode: "dark", defaultElementStyles: { strokeColor: "#000" } },
        { themeMode: "dark", defaultElementStyles: { strokeColor: "#fff" } },
      ),
    ).toBe(false);
  });

  it("matches pending keepalive markers by ETag progression and payload hash", () => {
    const prefs = { version: 1 as const, themeMode: "dark" as const };
    const rawText = serializeEditorPreferences(prefs);
    const { byteLength, hash } = hashPreferencesPayload(rawText);
    const pending = { baseEtag: '"v1"', byteLength, hash };

    expect(
      doesPendingPreferencesKeepaliveMatch(pending, {
        preferences: prefs,
        etag: '"v1"',
        rawText,
      }),
    ).toBe(false);
    expect(
      doesPendingPreferencesKeepaliveMatch(pending, {
        preferences: prefs,
        etag: '"v2"',
        rawText,
      }),
    ).toBe(true);

    // Out-of-order style keys canonicalize identically to backend key order.
    const outOfOrder = serializeEditorPreferences({
      defaultElementStyles: { opacity: 80, strokeColor: "#1971c2" },
      gridModeEnabled: true,
      themeMode: "dark",
    });
    const canonical = serializeEditorPreferences({
      themeMode: "dark",
      gridModeEnabled: true,
      defaultElementStyles: { strokeColor: "#1971c2", opacity: 80 },
    });
    expect(outOfOrder).toBe(canonical);
    const canonHash = hashPreferencesPayload(outOfOrder);
    expect(
      doesPendingPreferencesKeepaliveMatch(
        { baseEtag: '"v1"', ...canonHash },
        {
          preferences: {
            themeMode: "dark",
            gridModeEnabled: true,
            defaultElementStyles: { strokeColor: "#1971c2", opacity: 80 },
          },
          etag: '"v2"',
          rawText: '{"differentKeyOrder":true}',
        },
      ),
    ).toBe(true);
  });

  it("persists, reloads, and clears localStorage sync metadata", () => {
    localStorage.setItem(LOCAL_STORAGE_THEME_KEY, "dark");
    localStorage.setItem(PREFERENCES_REVISION_STORAGE_KEY, "r1");
    savePreferencesSyncMeta({
      userId: "u1",
      initialized: true,
      etag: '"e1"',
      pendingPatch: { themeMode: "dark" },
      seq: 3,
      pendingKeepalive: null,
    });
    expect(loadPreferencesSyncMeta()).toEqual({
      userId: "u1",
      initialized: true,
      etag: '"e1"',
      pendingPatch: { themeMode: "dark" },
      seq: 3,
      pendingKeepalive: null,
    });
    expect(localStorage.getItem(PREFERENCES_SYNC_META_KEY)).not.toBeNull();
    clearPreferencesLocalStorage();
    expect(localStorage.getItem(LOCAL_STORAGE_THEME_KEY)).toBeNull();
    expect(localStorage.getItem(PREFERENCES_SYNC_META_KEY)).toBeNull();
    expect(localStorage.getItem(PREFERENCES_REVISION_STORAGE_KEY)).toBeNull();
  });
});
