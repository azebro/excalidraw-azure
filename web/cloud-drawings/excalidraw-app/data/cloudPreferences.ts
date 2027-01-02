// Client + pure diff/merge/validation helpers for per-user cloud-synced
// Excalidraw editor preferences (backend/src/api.js, /api/v2/me/preferences).

import type { FontFamilyValues } from "@excalidraw/element/types";
import type { AppState } from "@excalidraw/excalidraw/types";

import { hashScenePayload, normalizeEtag } from "./cloudDrawings";

const PREFERENCES_API = "/api/v2/me/preferences";

export const MAX_PREFERENCES_BYTES = 8 * 1024;
export const PREFERENCES_SYNC_META_KEY = "excalidraw-azure-preferences-sync";
export const PREFERENCES_REVISION_STORAGE_KEY =
  "excalidraw-azure-preferences-rev";
export const LOCAL_STORAGE_THEME_KEY = "excalidraw-theme";

export type ThemeMode = "light" | "dark" | "system";
export type FillStyleValue = "hachure" | "cross-hatch" | "solid" | "zigzag";
export type StrokeStyleValue = "solid" | "dashed" | "dotted";

export type DefaultElementStyles = {
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: FillStyleValue;
  strokeWidth?: number;
  strokeStyle?: StrokeStyleValue;
  roughness?: number;
  fontFamily?: FontFamilyValues;
  opacity?: number;
};

export type EditorPreferences = {
  version?: 1;
  themeMode?: ThemeMode;
  gridModeEnabled?: boolean;
  gridSize?: number;
  gridStep?: number;
  defaultElementStyles?: DefaultElementStyles;
};

export type FullEditorPreferences = {
  version: 1;
  themeMode: ThemeMode;
  gridModeEnabled: boolean;
  gridSize: number;
  gridStep: number;
  defaultElementStyles: Required<DefaultElementStyles>;
};

export type PreferencesPatch = {
  themeMode?: ThemeMode;
  gridModeEnabled?: boolean;
  gridSize?: number;
  gridStep?: number;
  defaultElementStyles?: DefaultElementStyles;
};

export type PendingPreferencesKeepalive = {
  baseEtag: string | null;
  byteLength: number;
  hash: string;
};

export type PreferencesSyncMeta = {
  userId: string | null;
  /** True after at least one clean cloud GET (200 or 404) for userId. */
  initialized: boolean;
  etag: string | null;
  pendingPatch: PreferencesPatch;
  seq: number;
  pendingKeepalive: PendingPreferencesKeepalive | null;
};

export type PutPreferencesConcurrency = { etag: string } | { ifNoneMatch: "*" };

export type CloudPreferencesResponse = {
  preferences: EditorPreferences;
  etag: string;
  rawText: string;
};

export type PutPreferencesResult = {
  preferences: EditorPreferences;
  size: number;
  etag: string;
  updatedAt: string;
};

export type PreferenceAppState = Pick<
  AppState,
  | "gridModeEnabled"
  | "gridSize"
  | "gridStep"
  | "currentItemStrokeColor"
  | "currentItemBackgroundColor"
  | "currentItemFillStyle"
  | "currentItemStrokeWidth"
  | "currentItemStrokeStyle"
  | "currentItemRoughness"
  | "currentItemFontFamily"
  | "currentItemOpacity"
>;

export const DEFAULT_RESET_APP_STATE: PreferenceAppState = {
  gridModeEnabled: false,
  gridSize: 20,
  gridStep: 5,
  currentItemStrokeColor: "#1e1e1e",
  currentItemBackgroundColor: "transparent",
  currentItemFillStyle: "solid",
  currentItemStrokeWidth: 2,
  currentItemStrokeStyle: "solid",
  currentItemRoughness: 1,
  currentItemFontFamily: 5,
  currentItemOpacity: 100,
};

const VALID_THEME_MODES = new Set<string>(["light", "dark", "system"]);
const VALID_FILL_STYLES = new Set<string>([
  "hachure",
  "cross-hatch",
  "solid",
  "zigzag",
]);
const VALID_STROKE_STYLES = new Set<string>(["solid", "dashed", "dotted"]);
const VALID_FONT_FAMILIES = new Set<number>([1, 2, 3, 5, 6, 7, 8, 9, 10]);
const COLOR_RE =
  /^(transparent|#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8})$/;

const STYLE_KEYS: (keyof DefaultElementStyles)[] = [
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "fontFamily",
  "opacity",
];

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

const normalizeZero = (n: number): number => (Object.is(n, -0) ? 0 : n);

export class CloudPreferencesError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "CloudPreferencesError";
  }

  get isConflict() {
    return this.status === 412;
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isSignedOut() {
    return this.status === 401;
  }

  get isTooLarge() {
    return this.status === 413;
  }

  get isBadRequest() {
    return this.status === 400;
  }
}

export const defaultPreferencesSyncMeta = (
  userId: string | null = null,
): PreferencesSyncMeta => ({
  userId,
  initialized: false,
  etag: null,
  pendingPatch: {},
  seq: 0,
  pendingKeepalive: null,
});

const sanitizeStyles = (raw: unknown): DefaultElementStyles | undefined => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const src = raw as Record<string, unknown>;
  const out: DefaultElementStyles = {};
  if (
    hasOwn(src, "strokeColor") &&
    typeof src.strokeColor === "string" &&
    COLOR_RE.test(src.strokeColor)
  ) {
    out.strokeColor = src.strokeColor;
  }
  if (
    hasOwn(src, "backgroundColor") &&
    typeof src.backgroundColor === "string" &&
    COLOR_RE.test(src.backgroundColor)
  ) {
    out.backgroundColor = src.backgroundColor;
  }
  if (
    hasOwn(src, "fillStyle") &&
    typeof src.fillStyle === "string" &&
    VALID_FILL_STYLES.has(src.fillStyle)
  ) {
    out.fillStyle = src.fillStyle as FillStyleValue;
  }
  if (
    hasOwn(src, "strokeWidth") &&
    typeof src.strokeWidth === "number" &&
    Number.isFinite(src.strokeWidth) &&
    src.strokeWidth >= 0.5 &&
    src.strokeWidth <= 20
  ) {
    out.strokeWidth = normalizeZero(src.strokeWidth);
  }
  if (
    hasOwn(src, "strokeStyle") &&
    typeof src.strokeStyle === "string" &&
    VALID_STROKE_STYLES.has(src.strokeStyle)
  ) {
    out.strokeStyle = src.strokeStyle as StrokeStyleValue;
  }
  if (
    hasOwn(src, "roughness") &&
    typeof src.roughness === "number" &&
    Number.isInteger(src.roughness) &&
    src.roughness >= 0 &&
    src.roughness <= 2
  ) {
    out.roughness = normalizeZero(src.roughness);
  }
  if (
    hasOwn(src, "fontFamily") &&
    typeof src.fontFamily === "number" &&
    Number.isInteger(src.fontFamily) &&
    VALID_FONT_FAMILIES.has(src.fontFamily)
  ) {
    out.fontFamily = normalizeZero(src.fontFamily) as FontFamilyValues;
  }
  if (
    hasOwn(src, "opacity") &&
    typeof src.opacity === "number" &&
    Number.isInteger(src.opacity) &&
    src.opacity >= 0 &&
    src.opacity <= 100
  ) {
    out.opacity = normalizeZero(src.opacity);
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * Validates known preference fields against the allowlist and drops invalid
 * values or unknown future fields gracefully.
 */
export const sanitizeEditorPreferences = (raw: unknown): EditorPreferences => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const src = raw as Record<string, unknown>;
  const out: EditorPreferences = {};
  if (hasOwn(src, "version") && src.version === 1) {
    out.version = 1;
  }
  if (
    hasOwn(src, "themeMode") &&
    typeof src.themeMode === "string" &&
    VALID_THEME_MODES.has(src.themeMode)
  ) {
    out.themeMode = src.themeMode as ThemeMode;
  }
  if (
    hasOwn(src, "gridModeEnabled") &&
    typeof src.gridModeEnabled === "boolean"
  ) {
    out.gridModeEnabled = src.gridModeEnabled;
  }
  if (
    hasOwn(src, "gridSize") &&
    typeof src.gridSize === "number" &&
    Number.isInteger(src.gridSize) &&
    src.gridSize >= 1 &&
    src.gridSize <= 200
  ) {
    out.gridSize = normalizeZero(src.gridSize);
  }
  if (
    hasOwn(src, "gridStep") &&
    typeof src.gridStep === "number" &&
    Number.isInteger(src.gridStep) &&
    src.gridStep >= 1 &&
    src.gridStep <= 20
  ) {
    out.gridStep = normalizeZero(src.gridStep);
  }
  if (hasOwn(src, "defaultElementStyles")) {
    const styles = sanitizeStyles(src.defaultElementStyles);
    if (styles) {
      out.defaultElementStyles = styles;
    }
  }
  return out;
};

export const sanitizePreferencesPatch = (raw: unknown): PreferencesPatch => {
  const clean = sanitizeEditorPreferences(raw);
  const { version: _v, ...rest } = clean;
  return rest;
};

export const extractEditorPreferences = (
  appState: Partial<AppState>,
  appTheme: ThemeMode,
): FullEditorPreferences => {
  const rawTheme: ThemeMode = VALID_THEME_MODES.has(appTheme)
    ? appTheme
    : "light";
  const rawGridSize =
    typeof appState.gridSize === "number" &&
    Number.isInteger(appState.gridSize) &&
    appState.gridSize >= 1 &&
    appState.gridSize <= 200
      ? normalizeZero(appState.gridSize)
      : DEFAULT_RESET_APP_STATE.gridSize;
  const rawGridStep =
    typeof appState.gridStep === "number" &&
    Number.isInteger(appState.gridStep) &&
    appState.gridStep >= 1 &&
    appState.gridStep <= 20
      ? normalizeZero(appState.gridStep)
      : DEFAULT_RESET_APP_STATE.gridStep;
  const rawStrokeColor =
    typeof appState.currentItemStrokeColor === "string" &&
    COLOR_RE.test(appState.currentItemStrokeColor)
      ? appState.currentItemStrokeColor
      : DEFAULT_RESET_APP_STATE.currentItemStrokeColor;
  const rawBgColor =
    typeof appState.currentItemBackgroundColor === "string" &&
    COLOR_RE.test(appState.currentItemBackgroundColor)
      ? appState.currentItemBackgroundColor
      : DEFAULT_RESET_APP_STATE.currentItemBackgroundColor;
  const rawFill =
    typeof appState.currentItemFillStyle === "string" &&
    VALID_FILL_STYLES.has(appState.currentItemFillStyle)
      ? (appState.currentItemFillStyle as FillStyleValue)
      : (DEFAULT_RESET_APP_STATE.currentItemFillStyle as FillStyleValue);
  const rawStrokeWidth =
    typeof appState.currentItemStrokeWidth === "number" &&
    Number.isFinite(appState.currentItemStrokeWidth) &&
    appState.currentItemStrokeWidth >= 0.5 &&
    appState.currentItemStrokeWidth <= 20
      ? normalizeZero(appState.currentItemStrokeWidth)
      : DEFAULT_RESET_APP_STATE.currentItemStrokeWidth;
  const rawStrokeStyle =
    typeof appState.currentItemStrokeStyle === "string" &&
    VALID_STROKE_STYLES.has(appState.currentItemStrokeStyle)
      ? (appState.currentItemStrokeStyle as StrokeStyleValue)
      : (DEFAULT_RESET_APP_STATE.currentItemStrokeStyle as StrokeStyleValue);
  const rawRoughness =
    typeof appState.currentItemRoughness === "number" &&
    Number.isInteger(appState.currentItemRoughness) &&
    appState.currentItemRoughness >= 0 &&
    appState.currentItemRoughness <= 2
      ? normalizeZero(appState.currentItemRoughness)
      : DEFAULT_RESET_APP_STATE.currentItemRoughness;
  const rawFontFamily =
    typeof appState.currentItemFontFamily === "number" &&
    Number.isInteger(appState.currentItemFontFamily) &&
    VALID_FONT_FAMILIES.has(appState.currentItemFontFamily)
      ? (normalizeZero(appState.currentItemFontFamily) as FontFamilyValues)
      : DEFAULT_RESET_APP_STATE.currentItemFontFamily;
  const rawOpacity =
    typeof appState.currentItemOpacity === "number" &&
    Number.isInteger(appState.currentItemOpacity) &&
    appState.currentItemOpacity >= 0 &&
    appState.currentItemOpacity <= 100
      ? normalizeZero(appState.currentItemOpacity)
      : DEFAULT_RESET_APP_STATE.currentItemOpacity;

  return {
    version: 1,
    themeMode: rawTheme,
    gridModeEnabled: Boolean(appState.gridModeEnabled),
    gridSize: rawGridSize,
    gridStep: rawGridStep,
    defaultElementStyles: {
      strokeColor: rawStrokeColor,
      backgroundColor: rawBgColor,
      fillStyle: rawFill,
      strokeWidth: rawStrokeWidth,
      strokeStyle: rawStrokeStyle,
      roughness: rawRoughness,
      fontFamily: rawFontFamily,
      opacity: rawOpacity,
    },
  };
};

export const diffEditorPreferences = (
  prev: FullEditorPreferences,
  next: FullEditorPreferences,
): PreferencesPatch => {
  const patch: PreferencesPatch = {};
  if (prev.themeMode !== next.themeMode) {
    patch.themeMode = next.themeMode;
  }
  if (prev.gridModeEnabled !== next.gridModeEnabled) {
    patch.gridModeEnabled = next.gridModeEnabled;
  }
  if (prev.gridSize !== next.gridSize) {
    patch.gridSize = next.gridSize;
  }
  if (prev.gridStep !== next.gridStep) {
    patch.gridStep = next.gridStep;
  }
  const styleDiff: DefaultElementStyles = {};
  for (const key of STYLE_KEYS) {
    if (prev.defaultElementStyles[key] !== next.defaultElementStyles[key]) {
      (styleDiff as Record<string, unknown>)[key] =
        next.defaultElementStyles[key];
    }
  }
  if (Object.keys(styleDiff).length > 0) {
    patch.defaultElementStyles = styleDiff;
  }
  return patch;
};

export const isEmptyPreferencesPatch = (patch: PreferencesPatch): boolean => {
  if (hasOwn(patch, "themeMode") && patch.themeMode !== undefined) {
    return false;
  }
  if (hasOwn(patch, "gridModeEnabled") && patch.gridModeEnabled !== undefined) {
    return false;
  }
  if (hasOwn(patch, "gridSize") && patch.gridSize !== undefined) {
    return false;
  }
  if (hasOwn(patch, "gridStep") && patch.gridStep !== undefined) {
    return false;
  }
  if (
    patch.defaultElementStyles &&
    Object.keys(patch.defaultElementStyles).length > 0
  ) {
    return false;
  }
  return true;
};

export const mergePreferencesPatch = (
  base: PreferencesPatch,
  incoming: PreferencesPatch,
): PreferencesPatch => {
  const merged: PreferencesPatch = { ...base };
  if (incoming.themeMode !== undefined) {
    merged.themeMode = incoming.themeMode;
  }
  if (incoming.gridModeEnabled !== undefined) {
    merged.gridModeEnabled = incoming.gridModeEnabled;
  }
  if (incoming.gridSize !== undefined) {
    merged.gridSize = incoming.gridSize;
  }
  if (incoming.gridStep !== undefined) {
    merged.gridStep = incoming.gridStep;
  }
  if (
    incoming.defaultElementStyles &&
    Object.keys(incoming.defaultElementStyles).length > 0
  ) {
    merged.defaultElementStyles = {
      ...(base.defaultElementStyles ?? {}),
      ...incoming.defaultElementStyles,
    };
  }
  return merged;
};

export const applyPreferencesPatch = (
  remote: EditorPreferences,
  patch: PreferencesPatch,
): EditorPreferences => {
  const merged: EditorPreferences = { version: 1 };
  const themeMode =
    patch.themeMode !== undefined ? patch.themeMode : remote.themeMode;
  if (themeMode !== undefined) {
    merged.themeMode = themeMode;
  }
  const gridModeEnabled =
    patch.gridModeEnabled !== undefined
      ? patch.gridModeEnabled
      : remote.gridModeEnabled;
  if (gridModeEnabled !== undefined) {
    merged.gridModeEnabled = gridModeEnabled;
  }
  const gridSize =
    patch.gridSize !== undefined ? patch.gridSize : remote.gridSize;
  if (gridSize !== undefined) {
    merged.gridSize = gridSize;
  }
  const gridStep =
    patch.gridStep !== undefined ? patch.gridStep : remote.gridStep;
  if (gridStep !== undefined) {
    merged.gridStep = gridStep;
  }
  const styles: DefaultElementStyles = {
    ...(remote.defaultElementStyles ?? {}),
    ...(patch.defaultElementStyles ?? {}),
  };
  if (Object.keys(styles).length > 0) {
    merged.defaultElementStyles = styles;
  }
  return merged;
};

/**
 * After a PUT succeeds, removes only the fields whose current pending value
 * still equals what was sent so concurrent edits made mid-flight are retained.
 */
export const subtractSentPatch = (
  currentPending: PreferencesPatch,
  sentPatch: PreferencesPatch,
): PreferencesPatch => {
  const remaining: PreferencesPatch = {};
  if (
    currentPending.themeMode !== undefined &&
    currentPending.themeMode !== sentPatch.themeMode
  ) {
    remaining.themeMode = currentPending.themeMode;
  }
  if (
    currentPending.gridModeEnabled !== undefined &&
    currentPending.gridModeEnabled !== sentPatch.gridModeEnabled
  ) {
    remaining.gridModeEnabled = currentPending.gridModeEnabled;
  }
  if (
    currentPending.gridSize !== undefined &&
    currentPending.gridSize !== sentPatch.gridSize
  ) {
    remaining.gridSize = currentPending.gridSize;
  }
  if (
    currentPending.gridStep !== undefined &&
    currentPending.gridStep !== sentPatch.gridStep
  ) {
    remaining.gridStep = currentPending.gridStep;
  }
  if (currentPending.defaultElementStyles) {
    const remStyles: DefaultElementStyles = {};
    for (const key of STYLE_KEYS) {
      const curVal = currentPending.defaultElementStyles[key];
      const sentVal = sentPatch.defaultElementStyles?.[key];
      if (curVal !== undefined && curVal !== sentVal) {
        (remStyles as Record<string, unknown>)[key] = curVal;
      }
    }
    if (Object.keys(remStyles).length > 0) {
      remaining.defaultElementStyles = remStyles;
    }
  }
  return remaining;
};

export const buildAppStatePatchFromPreferences = (
  prefs: EditorPreferences,
  opts: { includeGridGeometry: boolean; pendingPatch?: PreferencesPatch },
): Partial<PreferenceAppState> => {
  const pending = opts.pendingPatch ?? {};
  const pendingStyles = pending.defaultElementStyles ?? {};
  const patch: Partial<PreferenceAppState> = {};

  if (
    prefs.gridModeEnabled !== undefined &&
    pending.gridModeEnabled === undefined
  ) {
    patch.gridModeEnabled = prefs.gridModeEnabled;
  }
  if (opts.includeGridGeometry) {
    if (prefs.gridSize !== undefined && pending.gridSize === undefined) {
      patch.gridSize = prefs.gridSize;
    }
    if (prefs.gridStep !== undefined && pending.gridStep === undefined) {
      patch.gridStep = prefs.gridStep;
    }
  }
  const s = prefs.defaultElementStyles;
  if (s) {
    if (
      s.strokeColor !== undefined &&
      pendingStyles.strokeColor === undefined
    ) {
      patch.currentItemStrokeColor = s.strokeColor;
    }
    if (
      s.backgroundColor !== undefined &&
      pendingStyles.backgroundColor === undefined
    ) {
      patch.currentItemBackgroundColor = s.backgroundColor;
    }
    if (s.fillStyle !== undefined && pendingStyles.fillStyle === undefined) {
      patch.currentItemFillStyle = s.fillStyle;
    }
    if (
      s.strokeWidth !== undefined &&
      pendingStyles.strokeWidth === undefined
    ) {
      patch.currentItemStrokeWidth = s.strokeWidth;
    }
    if (
      s.strokeStyle !== undefined &&
      pendingStyles.strokeStyle === undefined
    ) {
      patch.currentItemStrokeStyle = s.strokeStyle;
    }
    if (s.roughness !== undefined && pendingStyles.roughness === undefined) {
      patch.currentItemRoughness = s.roughness;
    }
    if (s.fontFamily !== undefined && pendingStyles.fontFamily === undefined) {
      patch.currentItemFontFamily = s.fontFamily;
    }
    if (s.opacity !== undefined && pendingStyles.opacity === undefined) {
      patch.currentItemOpacity = s.opacity;
    }
  }
  return patch;
};

export const preferencesEqual = (
  a: EditorPreferences,
  b: EditorPreferences,
): boolean => {
  if (
    a.themeMode !== b.themeMode ||
    a.gridModeEnabled !== b.gridModeEnabled ||
    a.gridSize !== b.gridSize ||
    a.gridStep !== b.gridStep
  ) {
    return false;
  }
  const sa = a.defaultElementStyles ?? {};
  const sb = b.defaultElementStyles ?? {};
  for (const key of STYLE_KEYS) {
    if (sa[key] !== sb[key]) {
      return false;
    }
  }
  return true;
};

export const serializeEditorPreferences = (
  prefs: EditorPreferences,
): string => {
  const canonical: EditorPreferences = { version: 1 };
  if (prefs.themeMode !== undefined) {
    canonical.themeMode = prefs.themeMode;
  }
  if (prefs.gridModeEnabled !== undefined) {
    canonical.gridModeEnabled = prefs.gridModeEnabled;
  }
  if (prefs.gridSize !== undefined) {
    canonical.gridSize = prefs.gridSize;
  }
  if (prefs.gridStep !== undefined) {
    canonical.gridStep = prefs.gridStep;
  }
  if (prefs.defaultElementStyles) {
    const styles: DefaultElementStyles = {};
    for (const key of STYLE_KEYS) {
      const value = prefs.defaultElementStyles[key];
      if (value !== undefined) {
        (styles as Record<string, unknown>)[key] = value;
      }
    }
    if (Object.keys(styles).length > 0) {
      canonical.defaultElementStyles = styles;
    }
  }
  return JSON.stringify(canonical);
};

export const hashPreferencesPayload = (
  json: string,
): { byteLength: number; hash: string } => hashScenePayload(json);

export const doesPendingPreferencesKeepaliveMatch = (
  pending: PendingPreferencesKeepalive | null,
  remote: CloudPreferencesResponse | null,
): boolean => {
  if (!pending || !remote) {
    return false;
  }
  if (
    pending.baseEtag !== null &&
    normalizeEtag(remote.etag) === normalizeEtag(pending.baseEtag)
  ) {
    return false;
  }
  const actual = hashPreferencesPayload(
    serializeEditorPreferences(remote.preferences),
  );
  return (
    actual.byteLength === pending.byteLength && actual.hash === pending.hash
  );
};

// --- Network client ---------------------------------------------------------

const isAbortError = (err: unknown, signal?: AbortSignal | null) =>
  Boolean(signal?.aborted) ||
  (err instanceof Error && err.name === "AbortError");

const request = async (init: RequestInit = {}): Promise<Response> => {
  let res: Response;
  try {
    res = await fetch(PREFERENCES_API, {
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
      ? new CloudPreferencesError("Could not reach the server.", 0)
      : new CloudPreferencesError("You are offline.", -1);
  }
  if (res.type === "opaqueredirect" || res.status === 401) {
    throw new CloudPreferencesError(
      "Your sign-in has expired. Reload to sync preferences.",
      401,
    );
  }
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      message = (await res.json()).error || message;
    } catch {}
    if (res.status === 412) {
      message = "Preferences were changed in another tab or browser.";
    } else if (res.status === 404 && message === "Not Found") {
      message = "Preferences not found";
    }
    throw new CloudPreferencesError(message, res.status);
  }
  return res;
};

export const getCloudPreferences = async (
  signal?: AbortSignal,
): Promise<CloudPreferencesResponse | null> => {
  let res: Response;
  try {
    res = await request({ signal });
  } catch (err) {
    if (err instanceof CloudPreferencesError && err.isNotFound) {
      return null;
    }
    throw err;
  }
  let rawText: string;
  try {
    rawText = await res.text();
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    throw navigator.onLine
      ? new CloudPreferencesError("Could not read cloud preferences.", 0)
      : new CloudPreferencesError("You are offline.", -1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CloudPreferencesError("Cloud preferences JSON is invalid.", 500);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudPreferencesError("Cloud preferences JSON is invalid.", 500);
  }
  const etag = res.headers.get("ETag")?.trim() || "";
  if (!etag) {
    throw new CloudPreferencesError(
      "Cloud preferences response is missing ETag.",
      500,
    );
  }
  return {
    preferences: sanitizeEditorPreferences(parsed),
    etag,
    rawText,
  };
};

export const putCloudPreferences = async (
  preferences: EditorPreferences,
  concurrency: PutPreferencesConcurrency,
  opts?: { keepalive?: boolean; serialized?: string },
): Promise<PutPreferencesResult> => {
  const body = opts?.serialized ?? serializeEditorPreferences(preferences);
  const payload = hashPreferencesPayload(body);
  const useKeepalive = Boolean(
    opts?.keepalive && payload.byteLength <= MAX_PREFERENCES_BYTES,
  );
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if ("ifNoneMatch" in concurrency) {
    headers["If-None-Match"] = concurrency.ifNoneMatch;
  } else {
    headers["If-Match"] = concurrency.etag;
  }
  const baseInit: RequestInit = { method: "PUT", headers, body };
  let res: Response;
  try {
    res = await request(
      useKeepalive ? { ...baseInit, keepalive: true } : baseInit,
    );
  } catch (error) {
    const canRetryNormally =
      useKeepalive &&
      error instanceof CloudPreferencesError &&
      error.status === 0 &&
      typeof document !== "undefined" &&
      !document.hidden &&
      navigator.onLine;
    if (!canRetryNormally) {
      throw error;
    }
    try {
      res = await request(baseInit);
    } catch (retryError) {
      if (
        retryError instanceof CloudPreferencesError &&
        retryError.isConflict
      ) {
        const fetched = await getCloudPreferences().catch(() => null);
        if (fetched) {
          const actual = hashPreferencesPayload(
            serializeEditorPreferences(fetched.preferences),
          );
          if (
            actual.byteLength === payload.byteLength &&
            actual.hash === payload.hash
          ) {
            return {
              preferences: fetched.preferences,
              size: actual.byteLength,
              etag: fetched.etag,
              updatedAt: new Date().toISOString(),
            };
          }
        }
      }
      throw retryError;
    }
  }
  return res.json();
};

// --- localStorage sync metadata & cross-tab revision ------------------------

export const loadPreferencesSyncMeta = (): PreferencesSyncMeta | null => {
  try {
    const raw = localStorage.getItem(PREFERENCES_SYNC_META_KEY);
    if (!raw) {
      return null;
    }
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return null;
    }
    const pk = data.pendingKeepalive;
    const pendingKeepalive: PendingPreferencesKeepalive | null =
      pk &&
      typeof pk === "object" &&
      (pk.baseEtag === null || typeof pk.baseEtag === "string") &&
      Number.isSafeInteger(pk.byteLength) &&
      pk.byteLength >= 0 &&
      typeof pk.hash === "string"
        ? { baseEtag: pk.baseEtag, byteLength: pk.byteLength, hash: pk.hash }
        : null;
    return {
      userId: typeof data.userId === "string" ? data.userId : null,
      initialized: Boolean(data.initialized),
      etag: typeof data.etag === "string" ? data.etag : null,
      pendingPatch: sanitizePreferencesPatch(data.pendingPatch),
      seq: Number.isSafeInteger(data.seq) && data.seq >= 0 ? data.seq : 0,
      pendingKeepalive,
    };
  } catch {
    return null;
  }
};

export const savePreferencesSyncMeta = (meta: PreferencesSyncMeta | null) => {
  try {
    if (meta) {
      localStorage.setItem(PREFERENCES_SYNC_META_KEY, JSON.stringify(meta));
    } else {
      localStorage.removeItem(PREFERENCES_SYNC_META_KEY);
    }
  } catch {}
};

export const clearPreferencesLocalStorage = () => {
  try {
    localStorage.removeItem(LOCAL_STORAGE_THEME_KEY);
    localStorage.removeItem(PREFERENCES_SYNC_META_KEY);
    localStorage.removeItem(PREFERENCES_REVISION_STORAGE_KEY);
  } catch {}
};

export const readPreferencesRevision = (): string | null => {
  try {
    return localStorage.getItem(PREFERENCES_REVISION_STORAGE_KEY);
  } catch {
    return null;
  }
};

export const bumpPreferencesRevision = (): string => {
  const rev = `${Date.now()}-${Math.random()}`;
  try {
    localStorage.setItem(PREFERENCES_REVISION_STORAGE_KEY, rev);
  } catch {}
  return rev;
};
