import { describe, expect, it } from "vitest";

import { MAX_DRAWING_NAME_LENGTH } from "../../data/cloudDrawings";

import {
  formatDayLabel,
  groupVersionBursts,
  makeVersionCopyName,
} from "./versionHistoryHelpers";

import type { DrawingVersionInfo } from "../../data/cloudDrawings";

const makeVersion = (
  iso: string,
  overrides: Partial<DrawingVersionInfo> = {},
): DrawingVersionInfo => ({
  versionId: iso,
  isCurrentVersion: false,
  updatedAt: iso,
  size: 1200,
  name: "Plan",
  ...overrides,
});

describe("groupVersionBursts", () => {
  it("returns empty array for no versions", () => {
    expect(groupVersionBursts([])).toEqual([]);
  });

  it("keeps a single current version ungrouped", () => {
    const v = makeVersion("2026-12-31T10:00:00.000Z", {
      isCurrentVersion: true,
    });
    const groups = groupVersionBursts(
      [v],
      5 * 60 * 1000,
      new Date("2026-12-31T12:00:00.000Z"),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].head).toEqual(v);
    expect(groups[0].older).toEqual([]);
    expect(groups[0].count).toBe(1);
    expect(groups[0].label).toBe("Current version");
    expect(groups[0].dayLabel).toBe("Today");
  });

  it("groups rapid autosaves within 5 minutes while preserving every version", () => {
    const v3 = makeVersion("2026-12-31T10:06:00.000Z", {
      isCurrentVersion: true,
    });
    const v2 = makeVersion("2026-12-31T10:04:00.000Z");
    const v1 = makeVersion("2026-12-31T10:01:00.000Z");
    const groups = groupVersionBursts(
      [v3, v2, v1],
      5 * 60 * 1000,
      new Date("2026-12-31T12:00:00.000Z"),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].head).toEqual(v3);
    expect(groups[0].older).toEqual([v2, v1]);
    expect(groups[0].count).toBe(3);
    expect(groups[0].label).toBe("Autosave burst (3 versions)");
  });

  it("splits bursts when gap exceeds burstWindowMs", () => {
    const v3 = makeVersion("2026-12-31T10:20:00.000Z", {
      isCurrentVersion: true,
    });
    const v2 = makeVersion("2026-12-31T10:18:00.000Z");
    const v1 = makeVersion("2026-12-31T10:00:00.000Z");
    const groups = groupVersionBursts(
      [v3, v2, v1],
      5 * 60 * 1000,
      new Date("2026-12-31T12:00:00.000Z"),
    );
    expect(groups).toHaveLength(2);
    expect(groups[0].count).toBe(2);
    expect(groups[1].head).toEqual(v1);
    expect(groups[1].label).toBe("Saved snapshot");
  });

  it("splits bursts across local calendar day boundaries even if close in time", () => {
    const now = new Date(2026, 11, 31, 12, 0, 0);
    const today = new Date(2026, 11, 31, 0, 1, 0).toISOString();
    const yesterday = new Date(2026, 11, 30, 23, 59, 0).toISOString();
    const groups = groupVersionBursts(
      [makeVersion(today, { isCurrentVersion: true }), makeVersion(yesterday)],
      5 * 60 * 1000,
      now,
    );
    expect(groups).toHaveLength(2);
    expect(groups[0].dayLabel).toBe("Today");
    expect(groups[1].dayLabel).toBe("Yesterday");
  });
});

describe("makeVersionCopyName", () => {
  it("appends formatted timestamp and respects UTF-16 max length", () => {
    const ts = new Date(2026, 11, 31, 9, 5, 0).toISOString();
    expect(makeVersionCopyName("Roadmap", ts)).toBe(
      "Roadmap (2026-12-31 09:05)",
    );

    const longEmoji = `${"a".repeat(105)}🚀`;
    const copy = makeVersionCopyName(longEmoji, ts);
    expect(copy.length).toBeLessThanOrEqual(MAX_DRAWING_NAME_LENGTH);
    expect(copy.endsWith(" (2026-12-31 09:05)")).toBe(true);
    // Must not leave a dangling high surrogate.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(copy)).toBe(false);
  });

  it("handles invalid dates gracefully", () => {
    expect(makeVersionCopyName("Roadmap", "not-a-date")).toBe(
      "Roadmap (version)",
    );
    expect(formatDayLabel("not-a-date")).toBe("Unknown date");
  });
});

describe("formatDayLabel", () => {
  it("formats older dates in same year vs previous year", () => {
    const now = new Date(2026, 11, 31, 12, 0, 0);
    const sameYear = new Date(2026, 5, 15, 12, 0, 0).toISOString();
    const prevYear = new Date(2025, 5, 15, 12, 0, 0).toISOString();
    expect(formatDayLabel(sameYear, now)).not.toContain("2026");
    expect(formatDayLabel(prevYear, now)).toContain("2025");
  });
});
