import { exportToBlob } from "@excalidraw/excalidraw";

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

import { THUMBNAIL_MAX_BYTES } from "../../data/cloudDrawings";

import { hasVisibleElements } from "./cloudDrawingsHelpers";

export type ThumbnailSnapshot = {
  elements: readonly ExcalidrawElement[];
  appState: Pick<AppState, "viewBackgroundColor" | "theme">;
  files: BinaryFiles;
};

const isAllowedMime = (type: string) =>
  type === "image/webp" || type === "image/png" || type === "";

/**
 * Generates a small raster WebP/PNG thumbnail (<= 256 KiB) for a saved scene.
 *
 * Explicitly disables `exportEmbedScene` and pins `exportScale: 1` so user
 * export preferences never bloat thumbnails or leak embedded scene JSON.
 * Treats `"transparent"` backgrounds as `#ffffff` so dark strokes stay legible
 * in dark mode UI themes.
 */
export const generateThumbnailBlob = async (
  snapshot: ThumbnailSnapshot,
): Promise<Blob | null> => {
  const visibleElements = snapshot.elements.filter((el) => !el.isDeleted);
  if (!hasVisibleElements(visibleElements)) {
    return null;
  }

  const rawBg = snapshot.appState.viewBackgroundColor;
  const viewBackgroundColor =
    !rawBg || rawBg === "transparent" ? "#ffffff" : rawBg;

  const baseAppState = {
    viewBackgroundColor,
    theme: snapshot.appState.theme,
    exportBackground: true,
    exportWithDarkMode: snapshot.appState.theme === "dark",
    exportEmbedScene: false,
    exportScale: 1 as const,
  };

  let blob = await exportToBlob({
    elements: visibleElements,
    appState: baseAppState,
    files: snapshot.files,
    mimeType: "image/webp",
    quality: 0.8,
    maxWidthOrHeight: 320,
    exportPadding: 16,
  });

  if (blob.size > THUMBNAIL_MAX_BYTES) {
    blob = await exportToBlob({
      elements: visibleElements,
      appState: baseAppState,
      files: snapshot.files,
      mimeType: "image/webp",
      quality: 0.65,
      maxWidthOrHeight: 200,
      exportPadding: 16,
    });
  }

  if (
    blob.size <= 0 ||
    blob.size > THUMBNAIL_MAX_BYTES ||
    !isAllowedMime(blob.type)
  ) {
    return null;
  }
  return blob;
};
