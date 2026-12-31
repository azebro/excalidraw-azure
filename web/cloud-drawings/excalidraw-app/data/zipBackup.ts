// Clean-room MIT zero-dependency PKZIP writer/reader and backup planner for
// "My drawings" export/import. Supports Store (method 0) on write, and both
// Store (method 0) and Deflate-raw (method 8 via Web DecompressionStream) on
// read, with streaming ZIP-bomb caps, CRC-32 verification, and strict
// path-traversal / Unicode / Windows-filename sanitization.

import {
  CloudDrawingsError,
  MAX_DRAWING_BYTES,
  MAX_DRAWING_NAME_LENGTH,
  MAX_WORKSPACES,
} from "./cloudDrawings";

import type { CloudDrawingInfo, Workspace } from "./cloudDrawings";

export const BACKUP_FORMAT = "excalidraw-azure-backup";
export const BACKUP_VERSION = 1;
export const MAX_IMPORT_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const MAX_IMPORT_ENTRIES = 500;
export const MAX_IMPORT_DRAWING_BYTES = MAX_DRAWING_BYTES;
export const MAX_IMPORT_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const EXPORT_IMPORT_CONCURRENCY = 3;

const PERSONAL_FOLDER = "Personal";
const RESERVED_FOLDER_KEYS = new Set(["personal", "__macosx"]);
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const ZIP_LFH_SIG = 0x04034b50;
const ZIP_CDH_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_UTF8 = 0x0800;
const DEFLATE_CHUNK_BYTES = 64 * 1024;

const textEncoder = new TextEncoder();
const textDecoderFatal = new TextDecoder("utf-8", { fatal: true });

export type BackupManifest = {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  exportedAt: string;
  workspaces: { name: string }[];
  drawings: { path: string; name: string; workspace: string | null }[];
};

export type ExportProgress = {
  done: number;
  total: number;
  currentName: string;
};

export type ZipExportResult = {
  blob: Blob;
  filename: string;
  drawingCount: number;
};

export type ZipWriteEntry = {
  path: string;
  data: Uint8Array;
};

export type ZipSkippedEntry = {
  path: string;
  reason: string;
};

export type ZipReadResult = {
  entries: Map<string, Uint8Array>;
  skipped: ZipSkippedEntry[];
};

export type PlannedImportDrawing = {
  sourcePath: string;
  originalName: string;
  targetName: string;
  targetWorkspace: string | null; // null = Personal
  existingWorkspaceId: string | null;
  collision: boolean;
  sceneJSON: string;
  byteLength: number;
};

export type ImportPlan = {
  drawings: PlannedImportDrawing[];
  workspacesToCreate: string[];
  collisions: number;
  skipped: ZipSkippedEntry[];
  warnings: string[];
};

export type ImportExecutionResult = {
  imported: number;
  workspacesCreated: number;
  failed: { path: string; name: string; error: string }[];
};

export type ZipLimits = {
  maxArchiveBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxManifestBytes: number;
};

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxArchiveBytes: MAX_IMPORT_ARCHIVE_BYTES,
  maxEntries: MAX_IMPORT_ENTRIES,
  maxEntryBytes: MAX_IMPORT_DRAWING_BYTES,
  maxTotalBytes: MAX_IMPORT_TOTAL_BYTES,
  maxManifestBytes: MAX_MANIFEST_BYTES,
};

// --- string & path sanitization ---------------------------------------------

export const truncateUtf16Safe = (str: string, maxLen: number): string => {
  if (str.length <= maxLen) {
    return str;
  }
  return str.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, "");
};

const normalizeText = (raw: string): string =>
  raw
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const normalizeDrawingName = (raw: string): string => {
  const name = truncateUtf16Safe(
    normalizeText(raw),
    MAX_DRAWING_NAME_LENGTH,
  ).trim();
  return name || "Untitled drawing";
};

/**
 * Mirrors backend `normalizeWorkspaceName`: NFC, collapse whitespace, max 120
 * chars, and returns `null` for empty or reserved `"personal"`.
 */
export const normalizeWorkspaceCandidate = (
  raw: string | null | undefined,
): string | null => {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = truncateUtf16Safe(
    normalizeText(raw),
    MAX_DRAWING_NAME_LENGTH,
  ).trim();
  if (!normalized || normalized.toLowerCase() === "personal") {
    return null;
  }
  return normalized;
};

export const nameKey = (name: string): string =>
  name.normalize("NFC").toLowerCase();

export const sanitizePathSegment = (raw: string, fallback: string): string => {
  let clean = raw
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  clean = truncateUtf16Safe(clean, 100).replace(/^[.\s]+|[.\s]+$/g, "");
  if (!clean) {
    return fallback;
  }
  if (WINDOWS_RESERVED_RE.test(clean)) {
    clean = `${clean}_`;
  }
  return clean;
};

const sanitizeZipPath = (raw: string): string | null => {
  const normalized = raw.replace(/\\/g, "/");
  // eslint-disable-next-line no-control-regex
  if (!normalized || /[\u0000-\u001f\u007f]/.test(normalized)) {
    return null;
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  const parts = normalized.split("/");
  if (parts.some((p) => p === "..")) {
    return null;
  }
  const filtered = parts.filter((p) => p !== "" && p !== ".");
  if (filtered.length === 0) {
    return null;
  }
  return filtered.join("/");
};

const isMetadataJunkPath = (path: string): boolean => {
  const parts = path.split("/");
  if (parts[0].toLowerCase() === "__macosx") {
    return true;
  }
  const base = parts[parts.length - 1];
  return base.startsWith("._");
};

const withSuffix = (base: string, suffix: string): string => {
  const trimmed = truncateUtf16Safe(
    base,
    MAX_DRAWING_NAME_LENGTH - suffix.length,
  ).trimEnd();
  return normalizeDrawingName(`${trimmed}${suffix}`);
};

const uniqueFileName = (
  base: string,
  ext: string,
  used: Set<string>,
): string => {
  let candidate = `${base}${ext}`;
  let n = 2;
  while (used.has(nameKey(candidate))) {
    const suffix = ` (${n++})`;
    candidate = `${truncateUtf16Safe(
      base,
      100 - suffix.length,
    ).trimEnd()}${suffix}${ext}`;
  }
  used.add(nameKey(candidate));
  return candidate;
};

// --- CRC-32 -----------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

// --- bounded concurrency helper ---------------------------------------------

const runWithConcurrency = async <T>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> => {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        await fn(items[index], index);
      }
    },
  );
  await Promise.all(workers);
};

// --- PKZIP writer (Store, method 0) -----------------------------------------

const toDosDateTime = (date: Date): { dosDate: number; dosTime: number } => {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
    dosTime: (hours << 11) | (minutes << 5) | seconds,
  };
};

export const buildZipBlob = (
  entries: readonly ZipWriteEntry[],
  now = new Date(),
): Blob => {
  if (entries.length > 0xffff) {
    throw new Error("Backup exceeds ZIP32 entry limit (65,535 files).");
  }
  const { dosDate, dosTime } = toDosDateTime(now);
  const parts: BlobPart[] = [];
  const centralParts: BlobPart[] = [];
  let offset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.path);
    const data = entry.data;
    const sum = crc32(data);
    if (
      offset > 0xffffffff ||
      data.byteLength > 0xffffffff ||
      nameBytes.byteLength > 0xffff
    ) {
      throw new Error("Backup exceeds ZIP32 size limits.");
    }

    const lfh = new Uint8Array(30);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, ZIP_LFH_SIG, true);
    lfhView.setUint16(4, 20, true); // version needed: 2.0
    lfhView.setUint16(6, ZIP_FLAG_UTF8, true);
    lfhView.setUint16(8, 0, true); // method: Store
    lfhView.setUint16(10, dosTime, true);
    lfhView.setUint16(12, dosDate, true);
    lfhView.setUint32(14, sum, true);
    lfhView.setUint32(18, data.byteLength, true);
    lfhView.setUint32(22, data.byteLength, true);
    lfhView.setUint16(26, nameBytes.byteLength, true);
    lfhView.setUint16(28, 0, true); // extra length
    parts.push(lfh, nameBytes, data as Uint8Array<ArrayBuffer>);

    const cdh = new Uint8Array(46);
    const cdhView = new DataView(cdh.buffer);
    cdhView.setUint32(0, ZIP_CDH_SIG, true);
    // versionMadeBy = 20 (MS-DOS) so zeroed external attrs never unpack as chmod 000.
    cdhView.setUint16(4, 20, true);
    cdhView.setUint16(6, 20, true); // version needed: 2.0
    cdhView.setUint16(8, ZIP_FLAG_UTF8, true);
    cdhView.setUint16(10, 0, true); // method: Store
    cdhView.setUint16(12, dosTime, true);
    cdhView.setUint16(14, dosDate, true);
    cdhView.setUint32(16, sum, true);
    cdhView.setUint32(20, data.byteLength, true);
    cdhView.setUint32(24, data.byteLength, true);
    cdhView.setUint16(28, nameBytes.byteLength, true);
    cdhView.setUint16(30, 0, true); // extra length
    cdhView.setUint16(32, 0, true); // comment length
    cdhView.setUint16(34, 0, true); // disk number start
    cdhView.setUint16(36, 0, true); // internal file attrs
    cdhView.setUint32(38, 0, true); // external file attrs
    cdhView.setUint32(42, offset, true);
    centralParts.push(cdh, nameBytes);

    offset += 30 + nameBytes.byteLength + data.byteLength;
    centralSize += 46 + nameBytes.byteLength;
  }

  if (offset > 0xffffffff || centralSize > 0xffffffff) {
    throw new Error("Backup exceeds ZIP32 offset limits.");
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, ZIP_EOCD_SIG, true);
  eocdView.setUint16(4, 0, true); // disk number
  eocdView.setUint16(6, 0, true); // disk with CD
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true); // comment length

  return new Blob([...parts, ...centralParts, eocd], {
    type: "application/zip",
  });
};

// --- backup exporter --------------------------------------------------------

export const exportLibraryZip = async (
  drawings: readonly CloudDrawingInfo[],
  workspaces: readonly Workspace[],
  fetchDrawingText: (id: string) => Promise<string>,
  onProgress?: (progress: ExportProgress) => void,
  now = new Date(),
): Promise<ZipExportResult> => {
  const activeWorkspaces = workspaces.filter((ws) => !ws.deleteMode);
  const wsById = new Map(activeWorkspaces.map((ws) => [ws.id, ws]));
  const usedFolders = new Set<string>(RESERVED_FOLDER_KEYS);
  const wsFolderMap = new Map<string, string>();

  for (const ws of activeWorkspaces) {
    const base = sanitizePathSegment(ws.name, "Workspace");
    let folder = base;
    let n = 2;
    while (usedFolders.has(nameKey(folder))) {
      const suffix = ` (${n++})`;
      folder = `${truncateUtf16Safe(
        base,
        100 - suffix.length,
      ).trimEnd()}${suffix}`;
    }
    usedFolders.add(nameKey(folder));
    wsFolderMap.set(ws.id, folder);
  }

  const usedFilesPerFolder = new Map<string, Set<string>>();
  const plannedEntries = drawings.map((drawing) => {
    const ws = drawing.workspaceId
      ? wsById.get(drawing.workspaceId) ?? null
      : null;
    const folder = ws ? wsFolderMap.get(ws.id)! : PERSONAL_FOLDER;
    let usedFiles = usedFilesPerFolder.get(folder);
    if (!usedFiles) {
      usedFiles = new Set<string>();
      usedFilesPerFolder.set(folder, usedFiles);
    }
    const base = sanitizePathSegment(drawing.name, "Untitled drawing");
    const file = uniqueFileName(base, ".excalidraw", usedFiles);
    return {
      drawing,
      workspaceName: ws ? ws.name : null,
      path: `${folder}/${file}`,
    };
  });

  const fetched = new Map<string, Uint8Array>();
  let done = 0;
  onProgress?.({ done: 0, total: plannedEntries.length, currentName: "" });

  await runWithConcurrency(
    plannedEntries,
    EXPORT_IMPORT_CONCURRENCY,
    async (item) => {
      const text = await fetchDrawingText(item.drawing.id);
      fetched.set(item.drawing.id, textEncoder.encode(text));
      done += 1;
      onProgress?.({
        done,
        total: plannedEntries.length,
        currentName: item.drawing.name,
      });
    },
  );

  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    workspaces: activeWorkspaces.map((ws) => ({ name: ws.name })),
    drawings: plannedEntries.map((item) => ({
      path: item.path,
      name: item.drawing.name,
      workspace: item.workspaceName,
    })),
  };

  const zipEntries: ZipWriteEntry[] = [
    {
      path: "manifest.json",
      data: textEncoder.encode(JSON.stringify(manifest, null, 2)),
    },
    ...plannedEntries.map((item) => ({
      path: item.path,
      data: fetched.get(item.drawing.id)!,
    })),
  ];

  const stamp = now.toISOString().slice(0, 10);
  return {
    blob: buildZipBlob(zipEntries, now),
    filename: `excalidraw-backup-${stamp}.zip`,
    drawingCount: plannedEntries.length,
  };
};

// --- PKZIP reader (Store + Deflate-raw, streaming bomb guards) --------------

const inflateDeflateRawBounded = async (
  compressed: Uint8Array,
  expectedSize: number,
  maxBytes: number,
): Promise<Uint8Array> => {
  if (typeof DecompressionStream !== "function") {
    throw new Error("Deflate decompression is not supported in this browser.");
  }
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let aborted = false;
  let overflowError: Error | null = null;

  const writePromise = (async () => {
    try {
      for (
        let off = 0;
        off < compressed.byteLength;
        off += DEFLATE_CHUNK_BYTES
      ) {
        if (aborted) {
          return;
        }
        const slice = compressed.subarray(
          off,
          Math.min(compressed.byteLength, off + DEFLATE_CHUNK_BYTES),
        );
        await writer.write(slice.slice());
      }
      if (!aborted) {
        await writer.close();
      }
    } catch (err) {
      if (!aborted) {
        overflowError = err instanceof Error ? err : new Error(String(err));
      }
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          aborted = true;
          overflowError = new Error("Entry exceeds maximum allowed size.");
          await Promise.allSettled([
            reader.cancel(overflowError),
            writer.abort(overflowError),
          ]);
          throw overflowError;
        }
        chunks.push(value);
      }
    }
  } finally {
    await Promise.allSettled([writePromise]);
  }

  if (overflowError) {
    throw overflowError;
  }
  if (total !== expectedSize) {
    throw new Error("Decompressed size does not match archive header.");
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
};

export const readZipEntries = async (
  buffer: ArrayBuffer,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Promise<ZipReadResult> => {
  if (buffer.byteLength > limits.maxArchiveBytes) {
    throw new Error(
      `Archive is too large (max ${Math.round(
        limits.maxArchiveBytes / 1024 / 1024,
      )} MiB).`,
    );
  }
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.byteLength < 22) {
    throw new Error("Not a valid ZIP archive.");
  }

  // Locate EOCD verifying exact comment length and central directory
  // signature so spoofed markers inside archive comments are skipped.
  const minPos = Math.max(0, bytes.byteLength - 22 - 0xffff);
  let eocdPos = -1;
  for (let pos = bytes.byteLength - 22; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) === ZIP_EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen !== bytes.byteLength) {
        continue;
      }
      const candEntries = view.getUint16(pos + 10, true);
      const candCdSize = view.getUint32(pos + 12, true);
      const candCdOffset = view.getUint32(pos + 16, true);
      const looksLikeZip64 =
        candEntries === 0xffff ||
        candCdSize === 0xffffffff ||
        candCdOffset === 0xffffffff;
      if (
        looksLikeZip64 ||
        (candCdOffset + candCdSize <= pos &&
          (candEntries === 0
            ? candCdSize === 0 && candCdOffset === pos
            : candCdOffset + 4 <= pos &&
              view.getUint32(candCdOffset, true) === ZIP_CDH_SIG))
      ) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos === -1) {
    throw new Error("Not a valid ZIP archive (missing end of directory).");
  }

  const diskNumber = view.getUint16(eocdPos + 4, true);
  const cdStartDisk = view.getUint16(eocdPos + 6, true);
  const diskEntries = view.getUint16(eocdPos + 8, true);
  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    diskEntries !== totalEntries ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("Multi-disk or ZIP64 archives are not supported.");
  }
  if (totalEntries > limits.maxEntries) {
    throw new Error(
      `Archive contains too many entries (${totalEntries}; max ${limits.maxEntries}).`,
    );
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new Error("Corrupt ZIP central directory bounds.");
  }

  const entries = new Map<string, Uint8Array>();
  const skipped: ZipSkippedEntry[] = [];
  let totalDecompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new Error("Corrupt ZIP central directory entry.");
    }
    if (view.getUint32(pos, true) !== ZIP_CDH_SIG) {
      throw new Error("Corrupt ZIP central directory signature.");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const lfhOffset = view.getUint32(pos + 42, true);

    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) {
      throw new Error("Corrupt ZIP central directory entry length.");
    }
    const rawNameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
    pos = headerEnd;

    let rawName: string;
    try {
      rawName = textDecoderFatal.decode(rawNameBytes);
    } catch {
      skipped.push({
        path: "(invalid UTF-8 name)",
        reason: "Invalid filename encoding",
      });
      continue;
    }

    if (rawName.endsWith("/") || rawName.endsWith("\\")) {
      continue;
    }
    const safePath = sanitizeZipPath(rawName);
    if (!safePath) {
      skipped.push({ path: rawName, reason: "Unsafe archive path" });
      continue;
    }
    if (isMetadataJunkPath(safePath)) {
      continue;
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      lfhOffset === 0xffffffff
    ) {
      skipped.push({
        path: safePath,
        reason: "ZIP64 entries are not supported",
      });
      continue;
    }
    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      skipped.push({
        path: safePath,
        reason: "Encrypted entry is not supported",
      });
      continue;
    }
    if (method !== 0 && method !== 8) {
      skipped.push({
        path: safePath,
        reason: `Unsupported compression method (${method})`,
      });
      continue;
    }
    if (entries.has(safePath)) {
      skipped.push({ path: safePath, reason: "Duplicate path in archive" });
      continue;
    }

    const entryLimit =
      safePath.toLowerCase() === "manifest.json"
        ? limits.maxManifestBytes
        : limits.maxEntryBytes;
    const remaining = limits.maxTotalBytes - totalDecompressed;
    if (uncompressedSize > entryLimit) {
      skipped.push({
        path: safePath,
        reason: `Entry exceeds size limit (${Math.round(
          entryLimit / 1024 / 1024,
        )} MiB)`,
      });
      continue;
    }
    if (uncompressedSize > remaining) {
      skipped.push({
        path: safePath,
        reason: "Archive total size limit exceeded",
      });
      continue;
    }

    if (lfhOffset + 30 > cdOffset) {
      skipped.push({
        path: safePath,
        reason: "Corrupt local file header offset",
      });
      continue;
    }
    if (view.getUint32(lfhOffset, true) !== ZIP_LFH_SIG) {
      skipped.push({ path: safePath, reason: "Corrupt local file header" });
      continue;
    }
    const lfhNameLen = view.getUint16(lfhOffset + 26, true);
    const lfhExtraLen = view.getUint16(lfhOffset + 28, true);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compressedSize > cdOffset) {
      skipped.push({ path: safePath, reason: "Entry data out of bounds" });
      continue;
    }

    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Uint8Array;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) {
        skipped.push({ path: safePath, reason: "Store entry size mismatch" });
        continue;
      }
      data = compressed.slice();
    } else {
      try {
        data = await inflateDeflateRawBounded(
          compressed,
          uncompressedSize,
          Math.min(uncompressedSize, entryLimit, remaining),
        );
      } catch (err) {
        skipped.push({
          path: safePath,
          reason: err instanceof Error ? err.message : "Decompression failed",
        });
        continue;
      }
    }

    if (crc32(data) !== expectedCrc >>> 0) {
      skipped.push({ path: safePath, reason: "CRC-32 checksum mismatch" });
      continue;
    }

    totalDecompressed += data.byteLength;
    entries.set(safePath, data);
  }

  return { entries, skipped };
};

// --- import planning & execution --------------------------------------------

const parseSceneJson = (
  bytes: Uint8Array,
): { json: string } | { error: string } => {
  let json: string;
  try {
    json = textDecoderFatal.decode(bytes);
  } catch {
    return { error: "Invalid UTF-8 encoding" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { error: "Invalid JSON" };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { elements?: unknown }).elements)
  ) {
    return { error: "Not a valid Excalidraw scene (missing elements array)" };
  }
  return { json };
};

const inferFromPath = (
  path: string,
): { workspace: string | null; name: string } => {
  const parts = path.split("/");
  const fileName = parts[parts.length - 1];
  const baseName = fileName.replace(/\.(excalidraw|json)$/i, "");
  const workspace =
    parts.length > 1 ? normalizeWorkspaceCandidate(parts[0]) : null;
  return { workspace, name: normalizeDrawingName(baseName) };
};

const parseManifest = (
  bytes: Uint8Array,
): { manifest: BackupManifest } | { error: string } => {
  let json: string;
  try {
    json = textDecoderFatal.decode(bytes);
  } catch {
    return { error: "manifest.json is not valid UTF-8" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { error: "manifest.json is not valid JSON" };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { format?: unknown }).format !== BACKUP_FORMAT ||
    !Array.isArray((parsed as { drawings?: unknown }).drawings)
  ) {
    return { error: "manifest.json has unexpected format" };
  }
  const raw = parsed as {
    workspaces?: unknown;
    drawings: unknown[];
  };
  const workspaces: { name: string }[] = [];
  if (Array.isArray(raw.workspaces)) {
    for (const w of raw.workspaces) {
      if (w && typeof (w as { name?: unknown }).name === "string") {
        workspaces.push({ name: (w as { name: string }).name });
      }
    }
  }
  const drawings: BackupManifest["drawings"] = [];
  for (const d of raw.drawings) {
    if (!d || typeof d !== "object") {
      continue;
    }
    const obj = d as { path?: unknown; name?: unknown; workspace?: unknown };
    if (typeof obj.path !== "string" || typeof obj.name !== "string") {
      continue;
    }
    const safe = sanitizeZipPath(obj.path);
    if (!safe) {
      continue;
    }
    drawings.push({
      path: safe,
      name: obj.name,
      workspace: typeof obj.workspace === "string" ? obj.workspace : null,
    });
  }
  return {
    manifest: {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: "",
      workspaces,
      drawings,
    },
  };
};

type RawCandidate = {
  sourcePath: string;
  name: string;
  workspaceName: string | null;
  bytes: Uint8Array;
};

export const planBackupImport = async (
  files: readonly File[],
  existingDrawings: readonly CloudDrawingInfo[],
  existingWorkspaces: readonly Workspace[],
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Promise<ImportPlan> => {
  if (files.length === 0) {
    return {
      drawings: [],
      workspacesToCreate: [],
      collisions: 0,
      skipped: [],
      warnings: [],
    };
  }
  if (files.length > limits.maxEntries) {
    throw new Error(
      `Too many files selected (${files.length}; max ${limits.maxEntries}).`,
    );
  }

  const skipped: ZipSkippedEntry[] = [];
  const warnings: string[] = [];
  const candidates: RawCandidate[] = [];
  const requestedWorkspaces: string[] = [];
  let totalDecodedBytes = 0;

  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".zip")) {
      if (file.size > limits.maxArchiveBytes) {
        skipped.push({
          path: file.name,
          reason: `Archive exceeds size limit (${Math.round(
            limits.maxArchiveBytes / 1024 / 1024,
          )} MiB)`,
        });
        continue;
      }
      const remainingTotal = Math.max(
        0,
        limits.maxTotalBytes - totalDecodedBytes,
      );
      const buffer = await file.arrayBuffer();
      let zip: ZipReadResult;
      try {
        zip = await readZipEntries(buffer, {
          ...limits,
          maxTotalBytes: remainingTotal,
        });
      } catch (err) {
        skipped.push({
          path: file.name,
          reason: err instanceof Error ? err.message : "Invalid ZIP archive",
        });
        continue;
      }
      skipped.push(...zip.skipped);
      for (const data of zip.entries.values()) {
        totalDecodedBytes += data.byteLength;
      }

      const consumed = new Set<string>();
      const manifestKey = [...zip.entries.keys()].find(
        (k) => k.toLowerCase() === "manifest.json",
      );
      if (manifestKey) {
        consumed.add(manifestKey);
        const parsed = parseManifest(zip.entries.get(manifestKey)!);
        if ("error" in parsed) {
          warnings.push(
            `${file.name}: ${parsed.error}; inferring from folders.`,
          );
        } else {
          for (const ws of parsed.manifest.workspaces) {
            const norm = normalizeWorkspaceCandidate(ws.name);
            if (norm) {
              requestedWorkspaces.push(norm);
            }
          }
          for (const item of parsed.manifest.drawings) {
            if (consumed.has(item.path)) {
              skipped.push({
                path: item.path,
                reason: "Duplicate entry in manifest.json",
              });
              continue;
            }
            const entry = zip.entries.get(item.path);
            if (!entry) {
              skipped.push({
                path: item.path,
                reason: "Listed in manifest.json but missing from archive",
              });
              continue;
            }
            consumed.add(item.path);
            candidates.push({
              sourcePath: item.path,
              name: normalizeDrawingName(item.name),
              workspaceName: normalizeWorkspaceCandidate(item.workspace),
              bytes: entry,
            });
          }
        }
      }

      for (const [path, data] of zip.entries) {
        if (consumed.has(path)) {
          continue;
        }
        if (!/\.(excalidraw|json)$/i.test(path)) {
          continue;
        }
        const inferred = inferFromPath(path);
        candidates.push({
          sourcePath: path,
          name: inferred.name,
          workspaceName: inferred.workspace,
          bytes: data,
        });
      }
    } else if (lower.endsWith(".excalidraw") || lower.endsWith(".json")) {
      if (file.size > limits.maxEntryBytes) {
        skipped.push({
          path: file.name,
          reason: `File exceeds size limit (${Math.round(
            limits.maxEntryBytes / 1024 / 1024,
          )} MiB)`,
        });
        continue;
      }
      if (totalDecodedBytes + file.size > limits.maxTotalBytes) {
        skipped.push({
          path: file.name,
          reason: "Total import size limit exceeded",
        });
        continue;
      }
      totalDecodedBytes += file.size;
      const buf = new Uint8Array(await file.arrayBuffer());
      const baseName = file.name.replace(/\.(excalidraw|json)$/i, "");
      candidates.push({
        sourcePath: file.name,
        name: normalizeDrawingName(baseName),
        workspaceName: null,
        bytes: buf,
      });
    } else {
      skipped.push({ path: file.name, reason: "Unsupported file type" });
    }
  }

  // Resolve workspaces (existing active, deleting fallback, 50-workspace cap).
  const existingWsByKey = new Map<string, Workspace>();
  for (const ws of existingWorkspaces) {
    existingWsByKey.set(nameKey(ws.name), ws);
  }
  const availableSlots = Math.max(
    0,
    MAX_WORKSPACES - existingWorkspaces.length,
  );
  const workspacesToCreate: string[] = [];
  const createKeys = new Set<string>();
  const deletingWarned = new Set<string>();
  let capWarned = false;

  const resolveWorkspace = (
    raw: string | null,
  ): { targetWorkspace: string | null; existingWorkspaceId: string | null } => {
    if (!raw) {
      return { targetWorkspace: null, existingWorkspaceId: null };
    }
    const key = nameKey(raw);
    const existing = existingWsByKey.get(key);
    if (existing) {
      if (existing.deleteMode) {
        if (!deletingWarned.has(key)) {
          deletingWarned.add(key);
          warnings.push(
            `Workspace "${existing.name}" is being deleted; its imported drawings will be placed in Personal.`,
          );
        }
        return { targetWorkspace: null, existingWorkspaceId: null };
      }
      return {
        targetWorkspace: existing.name,
        existingWorkspaceId: existing.id,
      };
    }
    if (createKeys.has(key)) {
      return { targetWorkspace: raw, existingWorkspaceId: null };
    }
    if (workspacesToCreate.length < availableSlots) {
      workspacesToCreate.push(raw);
      createKeys.add(key);
      return { targetWorkspace: raw, existingWorkspaceId: null };
    }
    if (!capWarned) {
      capWarned = true;
      warnings.push(
        `Workspace limit (${MAX_WORKSPACES}) reached; extra workspaces' drawings will be placed in Personal.`,
      );
    }
    return { targetWorkspace: null, existingWorkspaceId: null };
  };

  for (const wsName of requestedWorkspaces) {
    resolveWorkspace(wsName);
  }

  // Track taken drawing names per target bucket (existing + intra-import).
  const takenByBucket = new Map<string, Set<string>>();
  const bucketKey = (wsName: string | null) =>
    wsName ? `ws:${nameKey(wsName)}` : "personal";
  const getTaken = (wsName: string | null) => {
    const k = bucketKey(wsName);
    let set = takenByBucket.get(k);
    if (!set) {
      set = new Set<string>();
      takenByBucket.set(k, set);
    }
    return set;
  };
  const wsNameById = new Map(
    existingWorkspaces.filter((w) => !w.deleteMode).map((w) => [w.id, w.name]),
  );
  for (const d of existingDrawings) {
    const wsName = d.workspaceId ? wsNameById.get(d.workspaceId) ?? null : null;
    getTaken(wsName).add(nameKey(d.name));
  }

  const drawings: PlannedImportDrawing[] = [];
  let collisions = 0;

  for (const c of candidates) {
    const scene = parseSceneJson(c.bytes);
    if ("error" in scene) {
      skipped.push({ path: c.sourcePath, reason: scene.error });
      continue;
    }
    const { targetWorkspace, existingWorkspaceId } = resolveWorkspace(
      c.workspaceName,
    );
    const taken = getTaken(targetWorkspace);
    let targetName = c.name;
    let collision = false;
    if (taken.has(nameKey(targetName))) {
      collision = true;
      collisions += 1;
      let candidate = withSuffix(c.name, " (imported)");
      let n = 2;
      while (taken.has(nameKey(candidate))) {
        candidate = withSuffix(c.name, ` (imported ${n++})`);
      }
      targetName = candidate;
    }
    taken.add(nameKey(targetName));
    drawings.push({
      sourcePath: c.sourcePath,
      originalName: c.name,
      targetName,
      targetWorkspace,
      existingWorkspaceId,
      collision,
      sceneJSON: scene.json,
      byteLength: c.bytes.byteLength,
    });
  }

  return {
    drawings,
    workspacesToCreate,
    collisions,
    skipped,
    warnings,
  };
};

export const executeBackupImport = async (
  plan: ImportPlan,
  deps: {
    createWorkspace: (name: string) => Promise<Workspace>;
    refreshWorkspaces: () => Promise<Workspace[]>;
    createDrawing: (
      name: string,
      sceneJSON: string,
      workspaceId: string | null,
    ) => Promise<CloudDrawingInfo>;
  },
  onProgress?: (progress: ExportProgress) => void,
): Promise<ImportExecutionResult> => {
  const wsIdByKey = new Map<string, string>();
  const wsErrorByKey = new Map<string, string>();
  const failed: ImportExecutionResult["failed"] = [];
  let workspacesCreated = 0;
  let signedOutError: string | null = null;

  // Populate already-existing IDs from the plan.
  for (const d of plan.drawings) {
    if (d.targetWorkspace && d.existingWorkspaceId) {
      wsIdByKey.set(nameKey(d.targetWorkspace), d.existingWorkspaceId);
    }
  }

  for (const wsName of plan.workspacesToCreate) {
    const key = nameKey(wsName);
    if (wsIdByKey.has(key)) {
      continue;
    }
    try {
      const created = await deps.createWorkspace(wsName);
      wsIdByKey.set(key, created.id);
      workspacesCreated += 1;
    } catch (error) {
      if (error instanceof CloudDrawingsError && error.isSignedOut) {
        signedOutError = error.message;
        break;
      }
      if (error instanceof CloudDrawingsError && error.status === 409) {
        try {
          const refreshed = await deps.refreshWorkspaces();
          const match = refreshed.find(
            (w) => nameKey(w.name) === key && !w.deleteMode,
          );
          if (match) {
            wsIdByKey.set(key, match.id);
            continue;
          }
        } catch (refreshErr) {
          wsErrorByKey.set(
            key,
            refreshErr instanceof Error
              ? refreshErr.message
              : String(refreshErr),
          );
          continue;
        }
      }
      wsErrorByKey.set(
        key,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (signedOutError) {
    return {
      imported: 0,
      workspacesCreated,
      failed: plan.drawings.map((item) => ({
        path: item.sourcePath,
        name: item.targetName,
        error: signedOutError!,
      })),
    };
  }

  let done = 0;
  let imported = 0;
  onProgress?.({ done: 0, total: plan.drawings.length, currentName: "" });

  await runWithConcurrency(
    plan.drawings,
    EXPORT_IMPORT_CONCURRENCY,
    async (item) => {
      try {
        let workspaceId: string | null = item.existingWorkspaceId;
        if (item.targetWorkspace && !workspaceId) {
          const wsKey = nameKey(item.targetWorkspace);
          workspaceId = wsIdByKey.get(wsKey) ?? null;
          if (!workspaceId) {
            const detail = wsErrorByKey.get(wsKey);
            throw new Error(
              detail
                ? `Workspace "${item.targetWorkspace}" failed: ${detail}`
                : `Workspace "${item.targetWorkspace}" could not be created.`,
            );
          }
        }
        await deps.createDrawing(item.targetName, item.sceneJSON, workspaceId);
        imported += 1;
      } catch (error) {
        failed.push({
          path: item.sourcePath,
          name: item.targetName,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        done += 1;
        onProgress?.({
          done,
          total: plan.drawings.length,
          currentName: item.targetName,
        });
      }
    },
  );

  return { imported, workspacesCreated, failed };
};
