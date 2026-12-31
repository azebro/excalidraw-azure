// Safely prepares elements and files from an imported `.excalidraw` scene to
// be appended onto an existing canvas without ID/group/file collisions, stale
// tombstones, broken bindings, overlapping bounds, or invalid fractional
// indices.

import {
  getCommonBounds,
  syncInvalidIndicesImmutable,
} from "@excalidraw/element";

import type {
  ExcalidrawElement,
  FileId,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type { BinaryFileData, BinaryFiles } from "@excalidraw/excalidraw/types";

const APPEND_GAP_PX = 60;

const randomToken = (): string => {
  const bytes = new Uint8Array(12);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
};

const nextUniqueId = (used: Set<string>, prefix = ""): string => {
  let candidate = `${prefix}${randomToken()}`;
  while (used.has(candidate)) {
    candidate = `${prefix}${randomToken()}`;
  }
  used.add(candidate);
  return candidate;
};

export type AppendedSceneResult = {
  elements: OrderedExcalidrawElement[];
  appendedElements: OrderedExcalidrawElement[];
  appendedIds: string[];
  filesToAdd: BinaryFileData[];
};

export const prepareAppendedScene = (
  existingElements: readonly ExcalidrawElement[],
  existingFiles: BinaryFiles,
  importedElements: readonly ExcalidrawElement[],
  importedFiles: BinaryFiles,
): AppendedSceneResult | null => {
  const importedVisible = importedElements.filter((el) => !el.isDeleted);
  if (importedVisible.length === 0) {
    return null;
  }

  // Reserve ALL existing IDs and groupIds (including deleted tombstones) so
  // appended elements never resurrect or collide with existing history.
  const usedIds = new Set<string>(existingElements.map((el) => el.id));
  const usedGroupIds = new Set<string>();
  for (const el of existingElements) {
    for (const gid of el.groupIds) {
      usedGroupIds.add(gid);
    }
  }

  // Unconditionally remap every imported element ID and groupId.
  const idMap = new Map<string, string>();
  const groupMap = new Map<string, string>();
  for (const el of importedVisible) {
    idMap.set(el.id, nextUniqueId(usedIds));
    for (const gid of el.groupIds) {
      if (!groupMap.has(gid)) {
        groupMap.set(gid, nextUniqueId(usedGroupIds));
      }
    }
  }

  // Only copy image files actually referenced by visible imported elements.
  const referencedFileIds = new Set<string>();
  for (const el of importedVisible) {
    if ("fileId" in el && typeof el.fileId === "string") {
      referencedFileIds.add(el.fileId);
    }
  }

  // Remap image fileIds if an existing file has the same ID with different data.
  const usedFileIds = new Set<string>(Object.keys(existingFiles));
  const fileIdMap = new Map<string, FileId>();
  const filesToAdd: BinaryFileData[] = [];
  for (const [rawId, file] of Object.entries(importedFiles)) {
    if (!file || !referencedFileIds.has(rawId)) {
      continue;
    }
    const existing = existingFiles[rawId];
    if (existing) {
      if (existing.dataURL === file.dataURL) {
        fileIdMap.set(rawId, rawId as FileId);
      } else {
        const freshId = nextUniqueId(usedFileIds) as FileId;
        fileIdMap.set(rawId, freshId);
        filesToAdd.push({ ...file, id: freshId });
      }
    } else {
      usedFileIds.add(rawId);
      fileIdMap.set(rawId, rawId as FileId);
      filesToAdd.push(file);
    }
  }

  // Compute accurate bounds (handles rotated elements and negative line/arrow points).
  const existingVisible = existingElements.filter((el) => !el.isDeleted);
  let dx = 0;
  let dy = 0;
  if (existingVisible.length > 0) {
    const [, existingMinY, existingMaxX] = getCommonBounds(existingVisible);
    const [impMinX, impMinY] = getCommonBounds(importedVisible);
    if (
      Number.isFinite(existingMaxX) &&
      Number.isFinite(existingMinY) &&
      Number.isFinite(impMinX) &&
      Number.isFinite(impMinY)
    ) {
      dx = existingMaxX + APPEND_GAP_PX - impMinX;
      dy = existingMinY - impMinY;
    }
  }

  const now = Date.now();
  const remapped: ExcalidrawElement[] = importedVisible.map((el) => {
    const nextId = idMap.get(el.id)!;
    const nextGroupIds = el.groupIds.map((gid) => groupMap.get(gid) ?? gid);
    const nextFrameId =
      el.frameId !== null ? idMap.get(el.frameId) ?? null : null;
    const filteredBound = el.boundElements
      ? el.boundElements
          .filter((b) => idMap.has(b.id))
          .map((b) => ({
            ...b,
            id: idMap.get(b.id)!,
          }))
      : null;
    const nextBoundElements =
      filteredBound && filteredBound.length > 0 ? filteredBound : null;

    const base: Record<string, unknown> = {
      ...el,
      id: nextId,
      x: el.x + dx,
      y: el.y + dy,
      groupIds: nextGroupIds,
      frameId: nextFrameId,
      boundElements: nextBoundElements,
      // Clear fractional index so syncInvalidIndicesImmutable assigns strictly
      // monotonic indices after all existing elements.
      index: null,
      updated: now,
    };

    if ("containerId" in el && typeof el.containerId === "string") {
      base.containerId = idMap.get(el.containerId) ?? null;
    }
    if (
      "startBinding" in el &&
      el.startBinding &&
      typeof el.startBinding === "object"
    ) {
      const sb = el.startBinding as { elementId: string };
      base.startBinding = idMap.has(sb.elementId)
        ? { ...sb, elementId: idMap.get(sb.elementId)! }
        : null;
    }
    if (
      "endBinding" in el &&
      el.endBinding &&
      typeof el.endBinding === "object"
    ) {
      const eb = el.endBinding as { elementId: string };
      base.endBinding = idMap.has(eb.elementId)
        ? { ...eb, elementId: idMap.get(eb.elementId)! }
        : null;
    }
    if ("fileId" in el && typeof el.fileId === "string") {
      base.fileId = fileIdMap.get(el.fileId) ?? null;
    }

    return base as unknown as ExcalidrawElement;
  });

  const combined = [...existingElements, ...remapped];
  const syncedMap = syncInvalidIndicesImmutable(combined);
  const elements = syncedMap
    ? Array.from(syncedMap.values())
    : (combined as OrderedExcalidrawElement[]);

  const appendedIdSet = new Set(remapped.map((el) => el.id));
  const appendedElements = elements.filter((el) => appendedIdSet.has(el.id));

  return {
    elements,
    appendedElements,
    appendedIds: appendedElements.map((el) => el.id),
    filesToAdd,
  };
};
