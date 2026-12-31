import { describe, expect, it } from "vitest";

import type { LibraryItem } from "@excalidraw/excalidraw/types";

import {
  accumulateLibraryDelta,
  areLibrariesSemanticallyEqual,
  computeLibraryDelta,
  doesPendingKeepaliveMatch,
  hashLibraryPayload,
  isEmptyLibraryDelta,
  libraryItemContentKey,
  libraryItemFingerprint,
  mergeCloudAndLocalLibrary,
  serializeCloudLibrary,
} from "./cloudLibrary";

const makeItem = (
  id: string,
  opts: {
    name?: string;
    status?: "published" | "unpublished";
    x?: number;
    y?: number;
    width?: number;
    seed?: number;
    versionNonce?: number;
    elId?: string;
  } = {},
): LibraryItem =>
  ({
    id,
    name: opts.name ?? `Shape ${id}`,
    status: opts.status ?? "published",
    created: 1700000000000,
    elements: [
      {
        id: opts.elId ?? `el-${id}`,
        type: "rectangle",
        x: opts.x ?? 10,
        y: opts.y ?? 20,
        width: opts.width ?? 100,
        height: 60,
        seed: opts.seed ?? 1,
        version: 1,
        versionNonce: opts.versionNonce ?? 1,
        updated: 1700000000000,
        groupIds: [],
      },
    ],
  } as unknown as LibraryItem);

describe("libraryItemFingerprint & libraryItemContentKey", () => {
  it("detects name, status, and element changes in state fingerprint", () => {
    const base = makeItem("a");
    expect(libraryItemFingerprint(base)).toBe(
      libraryItemFingerprint(makeItem("a")),
    );
    expect(libraryItemFingerprint(base)).not.toBe(
      libraryItemFingerprint(makeItem("a", { name: "Renamed" })),
    );
    expect(libraryItemFingerprint(base)).not.toBe(
      libraryItemFingerprint(makeItem("a", { status: "unpublished" })),
    );
    expect(libraryItemFingerprint(base)).not.toBe(
      libraryItemFingerprint(makeItem("a", { width: 140 })),
    );
  });

  it("ignores volatile fields and origin offsets in content equivalence key", () => {
    const a = makeItem("id-1", {
      name: "Box",
      x: 100,
      y: 200,
      seed: 1,
      versionNonce: 11,
      elId: "e1",
    });
    const b = makeItem("id-2", {
      name: "Box",
      x: 500,
      y: -40,
      seed: 99,
      versionNonce: 22,
      elId: "e2",
    });
    const c = makeItem("id-3", { name: "Box", x: 100, y: 200, width: 250 });
    const d = makeItem("id-4", {
      name: "Replica DB",
      x: 100,
      y: 200,
      seed: 1,
      versionNonce: 11,
      elId: "e1",
    });
    expect(libraryItemContentKey(a)).toBe(libraryItemContentKey(b));
    expect(libraryItemContentKey(a)).not.toBe(libraryItemContentKey(c));
    expect(libraryItemContentKey(a)).not.toBe(libraryItemContentKey(d));
  });
});

describe("computeLibraryDelta & accumulateLibraryDelta", () => {
  it("produces empty delta when libraries are unchanged", () => {
    const a = [makeItem("1"), makeItem("2")];
    const b = [makeItem("1"), makeItem("2")];
    expect(areLibrariesSemanticallyEqual(a, b)).toBe(true);
    expect(isEmptyLibraryDelta(computeLibraryDelta(a, b))).toBe(true);
  });

  it("tracks add, rename/edit, and delete accurately", () => {
    const base = [makeItem("1"), makeItem("2")];
    const next = [makeItem("1", { name: "Updated" }), makeItem("3")];
    const delta = computeLibraryDelta(base, next);
    expect(delta.addedOrUpdatedIds.sort()).toEqual(["1", "3"]);
    expect(delta.deletedIds).toEqual(["2"]);
  });

  it("cancels add-then-delete and delete-then-re-add properly", () => {
    const d1 = accumulateLibraryDelta(
      { addedOrUpdatedIds: ["a"], deletedIds: ["b"] },
      { addedOrUpdatedIds: ["b"], deletedIds: ["a"] },
    );
    expect(d1.addedOrUpdatedIds).toEqual(["b"]);
    expect(d1.deletedIds).toEqual(["a"]);
  });
});

describe("mergeCloudAndLocalLibrary", () => {
  it("firstSync unions remote and local while deduplicating by content", () => {
    const remote = [makeItem("r1", { name: "Box", x: 0, y: 0, width: 100 })];
    const local = [
      makeItem("l-dup", { name: "Box", x: 250, y: 300, width: 100, seed: 42 }),
      makeItem("l-renamed", { name: "Replica Box", x: 0, y: 0, width: 100 }),
      makeItem("l-unique", { name: "Wide Box", width: 180 }),
    ];
    const merged = mergeCloudAndLocalLibrary(
      remote,
      local,
      { addedOrUpdatedIds: [], deletedIds: [] },
      { firstSync: true },
    );
    expect(merged.map((i) => i.id)).toEqual(["l-renamed", "l-unique", "r1"]);
  });

  it("firstSync 412 race preserves both fresh browsers' unique items", () => {
    const browserA = [makeItem("a1", { width: 80 })];
    const browserB = [makeItem("b1", { width: 120 })];
    const merged = mergeCloudAndLocalLibrary(
      browserA,
      browserB,
      { addedOrUpdatedIds: ["b1"], deletedIds: [] },
      { firstSync: true },
    );
    expect(merged.map((i) => i.id)).toEqual(["b1", "a1"]);
  });

  it("conflict merge keeps both tabs' additions and never resurrects deleted items", () => {
    const remote = [
      makeItem("base", { width: 100 }),
      makeItem("deleted-locally", { width: 110 }),
      makeItem("from-tab-a", { width: 120 }),
    ];
    const local = [
      makeItem("base", { name: "Base edited", width: 100 }),
      makeItem("from-tab-b", { width: 130 }),
    ];
    const delta = {
      addedOrUpdatedIds: ["base", "from-tab-b"],
      deletedIds: ["deleted-locally"],
    };
    const merged = mergeCloudAndLocalLibrary(remote, local, delta, {
      firstSync: false,
    });
    expect(merged.map((i) => i.id)).toEqual([
      "from-tab-b",
      "base",
      "from-tab-a",
    ]);
    expect(merged.find((i) => i.id === "base")?.name).toBe("Base edited");
    expect(merged.find((i) => i.id === "deleted-locally")).toBeUndefined();
  });
});

describe("doesPendingKeepaliveMatch", () => {
  it("matches only when remote ETag changed and payload hash matches", () => {
    const items = [makeItem("k1")];
    const rawText = serializeCloudLibrary(items);
    const { byteLength, hash } = hashLibraryPayload(rawText);
    const pending = { baseEtag: '"0x1"', byteLength, hash };

    expect(
      doesPendingKeepaliveMatch(pending, {
        libraryItems: items,
        etag: '"0x2"',
        rawText,
      }),
    ).toBe(true);
    expect(
      doesPendingKeepaliveMatch(pending, {
        libraryItems: items,
        etag: '"0x1"',
        rawText,
      }),
    ).toBe(false);
    expect(
      doesPendingKeepaliveMatch(pending, {
        libraryItems: [makeItem("other", { width: 999 })],
        etag: '"0x2"',
        rawText: serializeCloudLibrary([makeItem("other", { width: 999 })]),
      }),
    ).toBe(false);
  });
});
