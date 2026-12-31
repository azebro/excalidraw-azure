import { getCommonBounds } from "@excalidraw/element";
import { describe, expect, it } from "vitest";

import type {
  ExcalidrawElement,
  FileId,
  FractionalIndex,
} from "@excalidraw/element/types";
import type { BinaryFileData, BinaryFiles } from "@excalidraw/excalidraw/types";

import { prepareAppendedScene } from "./appendScene";

const rect = (
  id: string,
  overrides: Record<string, unknown> = {},
): ExcalidrawElement =>
  ({
    id,
    type: "rectangle",
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: "a0" as FractionalIndex,
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...overrides,
  } as unknown as ExcalidrawElement);

describe("prepareAppendedScene", () => {
  it("returns null when imported scene has zero visible elements", () => {
    const res = prepareAppendedScene(
      [rect("e1")],
      {},
      [rect("d1", { isDeleted: true })],
      {},
    );
    expect(res).toBeNull();
  });

  it("unconditionally remaps IDs, groups, bindings, containers, frames, and skips tombstones", () => {
    const existing = [
      rect("e1", {
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        groupIds: ["g1"],
        index: "a0",
      }),
      rect("tomb", { isDeleted: true, index: "a1" }),
    ];
    const imported = [
      rect("frame1", { x: 0, y: 0, width: 200, height: 200, index: "a0" }),
      rect("e1", {
        x: 10,
        y: 10,
        width: 100,
        height: 80,
        groupIds: ["g1"],
        frameId: "frame1",
        boundElements: [{ id: "txt1", type: "text" }],
        index: "a1",
      }),
      {
        ...rect("txt1", { type: "text", x: 15, y: 15, width: 50, height: 20 }),
        containerId: "e1",
        text: "hello",
        originalText: "hello",
        index: "a2",
      } as unknown as ExcalidrawElement,
      {
        ...rect("arr1", { type: "arrow", x: 0, y: 0, width: 50, height: 50 }),
        points: [
          [0, 0],
          [-40, -30],
        ],
        startBinding: { elementId: "e1", focus: 0, gap: 1 },
        endBinding: { elementId: "frame1", focus: 0, gap: 1 },
        index: "a3",
      } as unknown as ExcalidrawElement,
      rect("deleted-imp", { isDeleted: true, index: "a4" }),
    ];

    const res = prepareAppendedScene(existing, {}, imported, {});
    expect(res).not.toBeNull();
    const { elements, appendedElements, appendedIds } = res!;
    // Existing 2 (incl. tombstone) + 4 visible imported (deleted-imp dropped).
    expect(elements).toHaveLength(6);
    expect(appendedElements).toHaveLength(4);
    expect(
      appendedIds.every(
        (id) => !["e1", "frame1", "txt1", "arr1", "tomb"].includes(id),
      ),
    ).toBe(true);

    // Group ID must be remapped so it does not merge with existing "g1".
    const newRect = appendedElements.find((el) => el.boundElements?.length);
    expect(newRect).toBeDefined();
    expect(newRect!.groupIds[0]).not.toBe("g1");

    // Frame, container, and arrow bindings must point at the remapped IDs.
    const newFrame = appendedElements.find((el) => el.width === 200)!;
    expect(newRect!.frameId).toBe(newFrame.id);
    const newText = appendedElements.find(
      (el) => el.type === "text",
    ) as ExcalidrawElement & {
      containerId: string | null;
    };
    expect(newText.containerId).toBe(newRect!.id);
    expect(newRect!.boundElements![0].id).toBe(newText.id);
    const newArrow = appendedElements.find(
      (el) => el.type === "arrow",
    ) as ExcalidrawElement & {
      startBinding: { elementId: string };
      endBinding: { elementId: string };
    };
    expect(newArrow.startBinding.elementId).toBe(newRect!.id);
    expect(newArrow.endBinding.elementId).toBe(newFrame.id);

    // Accurate bounds offset (arrow has negative points [-40, -30]): no overlap with existing.
    const [, , existingMaxX] = getCommonBounds([existing[0]]);
    const [appMinX] = getCommonBounds(appendedElements);
    expect(appMinX).toBeGreaterThanOrEqual(existingMaxX + 59);

    // All fractional indices must be unique and strictly increasing.
    const indices = elements.map((el) => el.index);
    expect(new Set(indices).size).toBe(indices.length);
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]! > indices[i - 1]!).toBe(true);
    }
  });

  it("remaps colliding image fileId when dataURL differs and reuses when identical", () => {
    const existingFiles: BinaryFiles = {
      f1: {
        id: "f1" as FileId,
        mimeType: "image/png",
        dataURL: "data:image/png;base64,AAA",
        created: 1,
      } as BinaryFileData,
      f2: {
        id: "f2" as FileId,
        mimeType: "image/png",
        dataURL: "data:image/png;base64,SAME",
        created: 1,
      } as BinaryFileData,
    };
    const importedFiles: BinaryFiles = {
      f1: {
        id: "f1" as FileId,
        mimeType: "image/png",
        dataURL: "data:image/png;base64,BBB",
        created: 2,
      } as BinaryFileData,
      f2: {
        id: "f2" as FileId,
        mimeType: "image/png",
        dataURL: "data:image/png;base64,SAME",
        created: 2,
      } as BinaryFileData,
    };
    const imported = [
      rect("img1", { type: "image", fileId: "f1" }),
      rect("img2", { type: "image", fileId: "f2" }),
    ];
    const res = prepareAppendedScene(
      [rect("e1")],
      existingFiles,
      imported,
      importedFiles,
    )!;
    expect(res.filesToAdd).toHaveLength(1);
    expect(res.filesToAdd[0].id).not.toBe("f1");
    expect(res.filesToAdd[0].dataURL).toBe("data:image/png;base64,BBB");
    const [img1, img2] = res.appendedElements as (ExcalidrawElement & {
      fileId: string;
    })[];
    expect(img1.fileId).toBe(res.filesToAdd[0].id);
    expect(img2.fileId).toBe("f2");
  });

  it("drops dangling bindings/fileIds and ignores unused imported files", () => {
    const existing = [
      rect("host-el"),
      rect("host-img", { type: "image", fileId: "host-file" }),
    ];
    const existingFiles: BinaryFiles = {
      "host-file": {
        id: "host-file" as FileId,
        mimeType: "image/png",
        dataURL: "data:image/png;base64,HOST",
        created: 1,
      } as BinaryFileData,
    };
    const imported = [
      {
        ...rect("arr", {
          type: "arrow",
          boundElements: [{ id: "host-el", type: "text" }],
        }),
        points: [
          [0, 0],
          [40, 20],
        ],
        startBinding: { elementId: "host-el", focus: 0, gap: 1 },
        endBinding: { elementId: "missing-el", focus: 0, gap: 1 },
      } as unknown as ExcalidrawElement,
      rect("orphan-img", { type: "image", fileId: "host-file" }),
    ];
    const importedFiles: BinaryFiles = {
      "unused-file": {
        id: "unused-file" as FileId,
        mimeType: "image/png",
        dataURL: "data:image/png;base64,UNUSED",
        created: 2,
      } as BinaryFileData,
    };
    const res = prepareAppendedScene(
      existing,
      existingFiles,
      imported,
      importedFiles,
    )!;
    expect(res.filesToAdd).toEqual([]);
    const arr = res.appendedElements[0] as ExcalidrawElement & {
      startBinding: unknown;
      endBinding: unknown;
    };
    expect(arr.boundElements).toBeNull();
    expect(arr.startBinding).toBeNull();
    expect(arr.endBinding).toBeNull();
    const img = res.appendedElements[1] as ExcalidrawElement & {
      fileId: string | null;
    };
    expect(img.fileId).toBeNull();
  });
});
