import { MAX_DRAWING_NAME_LENGTH } from "../../data/cloudDrawings";

import type { DrawingVersionInfo } from "../../data/cloudDrawings";

export const DEFAULT_BURST_WINDOW_MS = 5 * 60 * 1000;

export const VERSION_RETENTION_NOTICE =
  "Previous versions are kept for at least 30 days in Azure Blob Storage, then automatically removed.";

export const TRASH_RETENTION_NOTICE =
  "Deleted drawings are kept for at least 30 days in Azure Blob Storage, then permanently removed. Restored drawings return to Personal.";

export type VersionBurstGroup = {
  id: string;
  dayKey: string;
  dayLabel: string;
  head: DrawingVersionInfo;
  older: DrawingVersionInfo[];
  count: number;
  label: string;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

const localDayKey = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return "unknown";
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

export const formatDayLabel = (iso: string, now = new Date()): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return "Unknown date";
  }
  const key = localDayKey(iso);
  if (key === localDayKey(now.toISOString())) {
    return "Today";
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (key === localDayKey(yesterday.toISOString())) {
    return "Yesterday";
  }
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
};

export const formatVersionTime = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  return d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
};

const versionTimestamp = (v: DrawingVersionInfo): number => {
  const ms = Date.parse(v.versionId || v.updatedAt);
  if (!Number.isNaN(ms)) {
    return ms;
  }
  const fallback = Date.parse(v.updatedAt);
  return Number.isNaN(fallback) ? 0 : fallback;
};

/**
 * Clean-room autosave burst grouping: combines consecutive versions (expected
 * newest-first) that fall on the same local calendar day and within
 * `burstWindowMs` of the previous item in the burst. Every underlying version
 * remains accessible inside `older` so none are hidden or merged away.
 */
export const groupVersionBursts = (
  versions: DrawingVersionInfo[],
  burstWindowMs = DEFAULT_BURST_WINDOW_MS,
  now = new Date(),
): VersionBurstGroup[] => {
  if (versions.length === 0) {
    return [];
  }
  const groups: VersionBurstGroup[] = [];
  for (const version of versions) {
    const ts = versionTimestamp(version);
    const dayKey = localDayKey(version.versionId || version.updatedAt);
    const prev = groups[groups.length - 1];
    if (prev && prev.dayKey === dayKey) {
      const prevTail =
        prev.older.length > 0 ? prev.older[prev.older.length - 1] : prev.head;
      const gap = Math.abs(versionTimestamp(prevTail) - ts);
      if (gap <= burstWindowMs) {
        prev.older.push(version);
        prev.count += 1;
        prev.label = `Autosave burst (${prev.count} versions)`;
        continue;
      }
    }
    groups.push({
      id: version.versionId,
      dayKey,
      dayLabel: formatDayLabel(version.updatedAt || version.versionId, now),
      head: version,
      older: [],
      count: 1,
      label: version.isCurrentVersion ? "Current version" : "Saved snapshot",
    });
  }
  return groups;
};

const truncateUtf16Safe = (str: string, maxLen: number) =>
  str.length <= maxLen
    ? str
    : str.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, "");

export const makeVersionCopyName = (baseName: string, iso: string): string => {
  const d = new Date(iso);
  const stamp = Number.isNaN(d.getTime())
    ? "version"
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(
        d.getHours(),
      )}:${pad2(d.getMinutes())}`;
  const suffix = ` (${stamp})`;
  const safeBase = truncateUtf16Safe(
    baseName.trim() || "Untitled drawing",
    MAX_DRAWING_NAME_LENGTH - suffix.length,
  ).trimEnd();
  return `${safeBase}${suffix}`;
};
