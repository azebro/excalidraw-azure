import { deflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  buildZipBlob,
  crc32,
  DEFAULT_ZIP_LIMITS,
  exportLibraryZip,
  planBackupImport,
  readZipEntries,
  sanitizePathSegment,
  truncateUtf16Safe,
} from "./zipBackup";

import type { CloudDrawingInfo, Workspace } from "./cloudDrawings";

const enc = new TextEncoder();

const scene = (id: string) =>
  JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: [{ id, type: "rectangle" }],
    appState: {},
    files: {},
  });

/** Builds a ZIP with customizable flags, method, extra lengths, and comment. */
const buildCustomZip = (
  entries: {
    name: string;
    data: Uint8Array;
    method?: number;
    flags?: number;
    lfhExtra?: Uint8Array;
    cdExtra?: Uint8Array;
    dataDescriptor?: boolean;
    crcOverride?: number;
    uncompressedOverride?: number;
  }[],
  opts: {
    archiveComment?: string;
    zip64Sentinel?: boolean;
  } = {},
): ArrayBuffer => {
  const parts: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const method = e.method ?? 0;
    const rawCrc = crc32(e.data);
    const crc = e.crcOverride ?? rawCrc;
    const compressed =
      method === 8 ? new Uint8Array(deflateRawSync(e.data)) : e.data;
    const lfhExtra = e.lfhExtra ?? new Uint8Array(0);
    const cdExtra = e.cdExtra ?? new Uint8Array(0);
    const flags = (e.flags ?? 0x0800) | (e.dataDescriptor ? 0x0008 : 0);

    const lfh = new Uint8Array(30);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, e.dataDescriptor ? 0 : crc, true);
    lv.setUint32(18, e.dataDescriptor ? 0 : compressed.byteLength, true);
    lv.setUint32(
      22,
      e.dataDescriptor ? 0 : e.uncompressedOverride ?? e.data.byteLength,
      true,
    );
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, lfhExtra.byteLength, true);
    parts.push(lfh, nameBytes, lfhExtra, compressed);

    let ddBytes = 0;
    if (e.dataDescriptor) {
      const dd = new Uint8Array(16);
      const dv = new DataView(dd.buffer);
      dv.setUint32(0, 0x08074b50, true);
      dv.setUint32(4, crc, true);
      dv.setUint32(8, compressed.byteLength, true);
      dv.setUint32(12, e.data.byteLength, true);
      parts.push(dd);
      ddBytes = 16;
    }

    const cdh = new Uint8Array(46);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, e.uncompressedOverride ?? e.data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, cdExtra.byteLength, true);
    cv.setUint32(42, offset, true);
    cds.push(cdh, nameBytes, cdExtra);

    offset +=
      30 +
      nameBytes.byteLength +
      lfhExtra.byteLength +
      compressed.byteLength +
      ddBytes;
  }

  const cdSize = cds.reduce((acc, p) => acc + p.byteLength, 0);
  const commentBytes = enc.encode(opts.archiveComment ?? "");
  const eocd = new Uint8Array(22 + commentBytes.byteLength);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, opts.zip64Sentinel ? 0xffff : entries.length, true);
  ev.setUint16(10, opts.zip64Sentinel ? 0xffff : entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, commentBytes.byteLength, true);
  eocd.set(commentBytes, 22);

  const all = [...parts, ...cds, eocd];
  const total = all.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of all) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out.buffer;
};

const makeFile = (
  name: string,
  data: ArrayBuffer | string,
  type = "",
): File => {
  const file = new File([data], name, { type });
  if (typeof file.arrayBuffer !== "function") {
    const raw =
      typeof data === "string"
        ? enc.encode(data).buffer.slice(0)
        : data.slice(0);
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => raw.slice(0),
    });
  }
  return file;
};

// jsdom's Blob lacks .arrayBuffer(); read via FileReader for test compatibility.
const blobToArrayBuffer = (blob: Blob): Promise<ArrayBuffer> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });

describe("zipBackup", () => {
  it("sanitizes Windows reserved names, leading dots, and UTF-16 surrogates", () => {
    expect(sanitizePathSegment("CON", "fallback")).toBe("CON_");
    expect(sanitizePathSegment("._draft", "fallback")).toBe("_draft");
    expect(sanitizePathSegment("???///...", "fallback")).toBe("fallback");
    const emoji = `${"a".repeat(10)}🚀`;
    expect(truncateUtf16Safe(emoji, 11)).toBe("a".repeat(10));
    expect(truncateUtf16Safe(emoji, 12)).toBe(emoji);
  });

  it("round-trips exportLibraryZip and planBackupImport with collision & folder edge cases", async () => {
    const workspaces: Workspace[] = [
      {
        id: "ws1",
        name: "Personal/",
        createdAt: "2026-01-01",
        deleteMode: null,
      },
      { id: "ws2", name: "Q1/Q2", createdAt: "2026-01-02", deleteMode: null },
      { id: "ws3", name: "Q1:Q2", createdAt: "2026-01-03", deleteMode: null },
      { id: "ws4", name: "EmptyWS", createdAt: "2026-01-04", deleteMode: null },
    ];
    const drawings: CloudDrawingInfo[] = [
      {
        id: "d1",
        name: "._draft",
        updatedAt: "2026-01-01",
        size: 50,
        etag: "e1",
        workspaceId: null,
      },
      {
        id: "d2",
        name: "Plan",
        updatedAt: "2026-01-01",
        size: 50,
        etag: "e2",
        workspaceId: "ws1",
      },
      {
        id: "d3",
        name: "Plan",
        updatedAt: "2026-01-01",
        size: 50,
        etag: "e3",
        workspaceId: "ws1",
      },
      {
        id: "d4",
        name: "CON",
        updatedAt: "2026-01-01",
        size: 50,
        etag: "e4",
        workspaceId: "ws2",
      },
    ];
    const exported = await exportLibraryZip(
      drawings,
      workspaces,
      async (id) => scene(id),
      undefined,
      new Date("2026-12-31T10:00:00Z"),
    );
    expect(exported.drawingCount).toBe(4);
    expect(exported.filename).toBe("excalidraw-backup-2026-12-31.zip");

    const exportedBuf = await blobToArrayBuffer(exported.blob);
    const parsedZip = await readZipEntries(exportedBuf);
    expect(parsedZip.skipped).toEqual([]);
    const manifest = JSON.parse(
      new TextDecoder().decode(parsedZip.entries.get("manifest.json")!),
    );
    expect(manifest.workspaces).toHaveLength(4);
    // ._draft must not start with ._ in exported path (otherwise round-trip skips it).
    expect(
      manifest.drawings.some((d: { path: string }) => d.path.includes("._")),
    ).toBe(false);
    // Personal/ workspace must not collide with Personal folder.
    const ws1Path = manifest.drawings.find(
      (d: { name: string }) => d.name === "Plan",
    ).path;
    expect(ws1Path.startsWith("Personal/")).toBe(false);

    // Import into empty account creates all 4 workspaces (including EmptyWS) and all 4 drawings.
    const zipFile = makeFile(exported.filename, exportedBuf, "application/zip");
    const freshPlan = await planBackupImport([zipFile], [], []);
    expect(freshPlan.workspacesToCreate).toEqual([
      "Personal/",
      "Q1/Q2",
      "Q1:Q2",
      "EmptyWS",
    ]);
    expect(freshPlan.drawings).toHaveLength(4);
    expect(freshPlan.collisions).toBe(1); // second "Plan" in ws1 collides intra-import
    expect(freshPlan.skipped).toEqual([]);
  });

  it("reads deflate-raw ZIP with bit-3 data descriptor and differing LFH/CD extra lengths", async () => {
    const payload = enc.encode(scene("deflate-1"));
    const buf = buildCustomZip([
      {
        name: "Design/Arch.excalidraw",
        data: payload,
        method: 8,
        dataDescriptor: true,
        lfhExtra: new Uint8Array([1, 2, 3, 4]),
        cdExtra: new Uint8Array([9]),
      },
    ]);
    const res = await readZipEntries(buf);
    expect(res.skipped).toEqual([]);
    expect(
      new TextDecoder().decode(res.entries.get("Design/Arch.excalidraw")!),
    ).toBe(scene("deflate-1"));
  });

  it("enforces streaming deflate-bomb limit, CRC check, invalid UTF-8, traversal, and spoofed EOCD", async () => {
    // 1. Streaming deflate bomb cutoff (100 KB zeroes with 16 KB entry cap).
    const bombBuf = buildCustomZip([
      { name: "bomb.excalidraw", data: new Uint8Array(100_000), method: 8 },
    ]);
    const bombRes = await readZipEntries(bombBuf, {
      ...DEFAULT_ZIP_LIMITS,
      maxEntryBytes: 16_000,
    });
    expect(bombRes.entries.size).toBe(0);
    expect(bombRes.skipped[0].reason).toMatch(/size limit/i);

    // 2. Path traversal, absolute path, Windows drive, encrypted, unsupported method, CRC mismatch, duplicate path.
    const badBuf = buildCustomZip([
      { name: "../evil.excalidraw", data: enc.encode(scene("e1")) },
      { name: "/abs.excalidraw", data: enc.encode(scene("e2")) },
      { name: "C:/drive.excalidraw", data: enc.encode(scene("e3")) },
      { name: "enc.excalidraw", data: enc.encode(scene("e4")), flags: 0x0801 },
      { name: "bzip.excalidraw", data: enc.encode(scene("e5")), method: 12 },
      {
        name: "crc.excalidraw",
        data: enc.encode(scene("e6")),
        crcOverride: 0xdeadbeef,
      },
      { name: "dup.excalidraw", data: enc.encode(scene("e7")) },
      { name: "dup.excalidraw", data: enc.encode(scene("e8")) },
    ]);
    const badRes = await readZipEntries(badBuf);
    expect([...badRes.entries.keys()]).toEqual(["dup.excalidraw"]);
    expect(
      new TextDecoder().decode(badRes.entries.get("dup.excalidraw")!),
    ).toBe(scene("e7"));
    expect(badRes.skipped).toHaveLength(7);

    // 3. Invalid UTF-8 scene bytes rejected by fatal TextDecoder.
    const badUtf8Zip = buildZipBlob([
      { path: "badutf8.excalidraw", data: new Uint8Array([0xff, 0xfe, 0xfd]) },
    ]);
    const badUtf8Plan = await planBackupImport(
      [makeFile("bad.zip", await blobToArrayBuffer(badUtf8Zip))],
      [],
      [],
    );
    expect(badUtf8Plan.drawings).toHaveLength(0);
    expect(badUtf8Plan.skipped[0].reason).toMatch(/UTF-8/i);

    // 4. Fake EOCD signature inside ZIP comment must be ignored cleanly.
    const fakeComment = `helloPK\x05\x06${"\x00".repeat(18)}`;
    const commentZip = buildCustomZip(
      [{ name: "ok.excalidraw", data: enc.encode(scene("ok")) }],
      { archiveComment: fakeComment },
    );
    const commentRes = await readZipEntries(commentZip);
    expect(commentRes.entries.has("ok.excalidraw")).toBe(true);

    // 5. ZIP64 sentinel rejected.
    const z64 = buildCustomZip(
      [{ name: "ok.excalidraw", data: enc.encode(scene("ok")) }],
      { zip64Sentinel: true },
    );
    await expect(readZipEntries(z64)).rejects.toThrow(/ZIP64/i);
  });

  it("matches NFD vs NFC workspaces, falls back on deleting workspace and 50-workspace cap, and caps standalone files", async () => {
    const nfcName = "Café";
    const nfdName = nfcName.normalize("NFD");
    const existingWs: Workspace[] = [
      {
        id: "w-cafe",
        name: nfcName,
        createdAt: "2026-01-01",
        deleteMode: null,
      },
      {
        id: "w-del",
        name: "Closing",
        createdAt: "2026-01-02",
        deleteMode: "delete",
      },
    ];
    const zipBlob = buildZipBlob([
      { path: `${nfdName}/Doc.excalidraw`, data: enc.encode(scene("1")) },
      { path: "Closing/Saved.excalidraw", data: enc.encode(scene("2")) },
    ]);
    const plan = await planBackupImport(
      [makeFile("b.zip", await blobToArrayBuffer(zipBlob))],
      [],
      existingWs,
    );
    expect(plan.workspacesToCreate).toEqual([]);
    expect(
      plan.drawings.find((d) => d.originalName === "Doc")?.existingWorkspaceId,
    ).toBe("w-cafe");
    expect(
      plan.drawings.find((d) => d.originalName === "Saved")?.targetWorkspace,
    ).toBe(null);
    expect(plan.warnings.some((w) => w.includes("being deleted"))).toBe(true);

    // 50-workspace cap fallback.
    const fifty: Workspace[] = Array.from({ length: 50 }, (_, i) => ({
      id: `w${i}`,
      name: `WS-${i}`,
      createdAt: "2026-01-01",
      deleteMode: null,
    }));
    const capBlob = buildZipBlob([
      { path: "Extra/One.excalidraw", data: enc.encode(scene("3")) },
    ]);
    const capPlan = await planBackupImport(
      [makeFile("cap.zip", await blobToArrayBuffer(capBlob))],
      [],
      fifty,
    );
    expect(capPlan.workspacesToCreate).toEqual([]);
    expect(capPlan.drawings[0].targetWorkspace).toBe(null);
    expect(capPlan.warnings.some((w) => w.includes("limit (50)"))).toBe(true);

    // Standalone file size limit.
    const bigFile = makeFile("big.excalidraw", "x".repeat(200));
    const standPlan = await planBackupImport([bigFile], [], [], {
      ...DEFAULT_ZIP_LIMITS,
      maxEntryBytes: 100,
    });
    expect(standPlan.drawings).toHaveLength(0);
    expect(standPlan.skipped[0].reason).toMatch(/size limit/i);

    // Lying CDH deflate bomb (uncompressedSize = 100, actual = 50_000).
    const lieBuf = buildCustomZip([
      {
        name: "lie.excalidraw",
        data: new Uint8Array(50_000),
        method: 8,
        uncompressedOverride: 100,
      },
    ]);
    const lieRes = await readZipEntries(lieBuf);
    expect(lieRes.entries.size).toBe(0);
    expect(lieRes.skipped[0].reason).toMatch(/maximum allowed size/i);

    // Multi-archive aggregate maxTotalBytes.
    const zipA = buildZipBlob([
      { path: "a.excalidraw", data: enc.encode(scene("a")) },
    ]);
    const zipB = buildZipBlob([
      { path: "b.excalidraw", data: enc.encode(scene("b")) },
    ]);
    const aggPlan = await planBackupImport(
      [
        makeFile("a.zip", await blobToArrayBuffer(zipA)),
        makeFile("b.zip", await blobToArrayBuffer(zipB)),
      ],
      [],
      [],
      { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: scene("a").length + 10 },
    );
    expect(aggPlan.drawings).toHaveLength(1);
    expect(
      aggPlan.skipped.some((s) => /total size limit/i.test(s.reason)),
    ).toBe(true);

    // Duplicate item.path in manifest.json skipped.
    const dupManifest = JSON.stringify({
      format: "excalidraw-azure-backup",
      version: 1,
      workspaces: [],
      drawings: [
        { path: "Personal/One.excalidraw", name: "One", workspace: null },
        { path: "Personal/One.excalidraw", name: "One", workspace: null },
      ],
    });
    const dupManZip = buildZipBlob([
      { path: "manifest.json", data: enc.encode(dupManifest) },
      { path: "Personal/One.excalidraw", data: enc.encode(scene("one")) },
    ]);
    const dupManPlan = await planBackupImport(
      [makeFile("dupman.zip", await blobToArrayBuffer(dupManZip))],
      [],
      [],
    );
    expect(dupManPlan.drawings).toHaveLength(1);
    expect(
      dupManPlan.skipped.some((s) => /duplicate entry/i.test(s.reason)),
    ).toBe(true);
  });
});
