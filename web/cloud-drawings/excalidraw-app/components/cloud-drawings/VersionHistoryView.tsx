import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  getDrawingVersion,
  listDrawingVersions,
} from "../../data/cloudDrawings";

import { errorMessage, formatSize, formatWhen } from "./cloudDrawingsHelpers";
import {
  formatVersionTime,
  groupVersionBursts,
  makeVersionCopyName,
  VERSION_RETENTION_NOTICE,
} from "./versionHistoryHelpers";
import { VersionPreviewCanvas } from "./VersionPreviewCanvas";

import type {
  CloudDrawingInfo,
  DrawingVersionInfo,
} from "../../data/cloudDrawings";

const isAbort = (err: unknown, signal: AbortSignal) =>
  signal.aborted || (err instanceof Error && err.name === "AbortError");

export const VersionHistoryView = ({
  drawing,
  isActive,
  busy,
  darkMode,
  onRestoreVersion,
  onOpenAsCopy,
  onMutationStateChange,
}: {
  drawing: CloudDrawingInfo;
  isActive: boolean;
  busy: boolean;
  darkMode: boolean;
  onRestoreVersion: (
    drawing: CloudDrawingInfo,
    versionId: string,
  ) => Promise<CloudDrawingInfo | null>;
  onOpenAsCopy: (
    drawing: CloudDrawingInfo,
    sceneText: string,
    copyName: string,
  ) => Promise<boolean>;
  onMutationStateChange: (inFlight: boolean) => void;
}) => {
  const [versions, setVersions] = useState<DrawingVersionInfo[] | null>(null);
  const [listError, setListError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedBursts, setExpandedBursts] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [mutating, setMutating] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const activeVersionIdRef = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setListError("");
    setVersions(null);
    void (async () => {
      try {
        const list = await listDrawingVersions(drawing.id, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setVersions(list);
        const currentSelected = activeVersionIdRef.current;
        const firstPrevious = list.find((v) => !v.isCurrentVersion);
        const nextSelected =
          currentSelected && list.some((v) => v.versionId === currentSelected)
            ? currentSelected
            : firstPrevious?.versionId ?? list[0]?.versionId ?? null;
        setSelectedId(nextSelected);
        if (nextSelected) {
          const burstGroups = groupVersionBursts(list);
          const owner = burstGroups.find((g) =>
            g.older.some((o) => o.versionId === nextSelected),
          );
          if (owner) {
            setExpandedBursts((prev) =>
              prev.has(owner.id) ? prev : new Set([...prev, owner.id]),
            );
          }
        }
      } catch (err) {
        if (isAbort(err, controller.signal)) {
          return;
        }
        setListError(errorMessage(err));
        setVersions([]);
      }
    })();
    return () => controller.abort();
  }, [drawing.id, reloadNonce]);

  useEffect(() => {
    activeVersionIdRef.current = selectedId;
    if (!selectedId) {
      setPreviewText(null);
      setPreviewError("");
      setPreviewLoading(false);
      return;
    }
    const controller = new AbortController();
    setPreviewLoading(true);
    setPreviewError("");
    setPreviewText(null);
    void (async () => {
      try {
        const result = await getDrawingVersion(
          drawing.id,
          selectedId,
          controller.signal,
        );
        if (
          controller.signal.aborted ||
          activeVersionIdRef.current !== selectedId
        ) {
          return;
        }
        setPreviewText(result.text);
      } catch (err) {
        if (isAbort(err, controller.signal)) {
          return;
        }
        setPreviewError(errorMessage(err));
      } finally {
        if (!controller.signal.aborted) {
          setPreviewLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [drawing.id, selectedId, reloadNonce]);

  const groups = useMemo(() => groupVersionBursts(versions ?? []), [versions]);

  const selectedVersion = useMemo(
    () => versions?.find((v) => v.versionId === selectedId) ?? null,
    [versions, selectedId],
  );

  const effectiveBusy = busy || mutating;

  const toggleBurst = useCallback((groupId: string) => {
    setExpandedBursts((current) => {
      const next = new Set(current);
      if (!next.delete(groupId)) {
        next.add(groupId);
      }
      return next;
    });
  }, []);

  const handleRestore = async () => {
    if (!selectedVersion || selectedVersion.isCurrentVersion || effectiveBusy) {
      return;
    }
    setActionError("");
    setActionNotice("");
    setMutating(true);
    onMutationStateChange(true);
    try {
      const updated = await onRestoreVersion(
        drawing,
        selectedVersion.versionId,
      );
      if (updated) {
        setActionNotice(
          `Restored snapshot from ${formatVersionTime(
            selectedVersion.updatedAt,
          )} as the latest version.${isActive ? " Canvas reloaded." : ""}`,
        );
        setSelectedId(null);
        setReloadNonce((n) => n + 1);
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setMutating(false);
      onMutationStateChange(false);
    }
  };

  const handleOpenCopy = async () => {
    if (!selectedVersion || !previewText || effectiveBusy) {
      return;
    }
    setActionError("");
    setActionNotice("");
    setMutating(true);
    onMutationStateChange(true);
    try {
      const copyName = makeVersionCopyName(
        drawing.name,
        selectedVersion.updatedAt,
      );
      await onOpenAsCopy(drawing, previewText, copyName);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setMutating(false);
      onMutationStateChange(false);
    }
  };

  const renderVersionItem = (v: DrawingVersionInfo, nested = false) => {
    const isSelected = v.versionId === selectedId;
    return (
      <button
        key={v.versionId}
        type="button"
        className={`CloudDrawingsDialog__version-item${
          isSelected ? " CloudDrawingsDialog__version-item--selected" : ""
        }${nested ? " CloudDrawingsDialog__version-item--nested" : ""}`}
        data-testid="version-history-item"
        data-version-id={v.versionId}
        aria-pressed={isSelected}
        disabled={effectiveBusy}
        onClick={() => {
          setActionError("");
          setActionNotice("");
          setSelectedId(v.versionId);
        }}
      >
        <span className="CloudDrawingsDialog__version-time">
          {formatVersionTime(v.updatedAt)}
          {v.isCurrentVersion && (
            <span className="CloudDrawingsDialog__badge">Current</span>
          )}
        </span>
        <span className="CloudDrawingsDialog__item-meta">
          {formatWhen(v.updatedAt)} · {formatSize(v.size)}
        </span>
      </button>
    );
  };

  let lastDayKey = "";

  return (
    <div
      className="CloudDrawingsDialog__history"
      data-testid="version-history-view"
    >
      {listError && (
        <div className="CloudDrawingsDialog__error" role="alert">
          {listError}
        </div>
      )}
      {actionError && (
        <div className="CloudDrawingsDialog__error" role="alert">
          {actionError}
        </div>
      )}
      {actionNotice && (
        <div className="CloudDrawingsDialog__notice" role="status">
          {actionNotice}
        </div>
      )}

      {versions === null ? (
        <div className="CloudDrawingsDialog__empty">Loading versions…</div>
      ) : versions.length === 0 ? (
        <div className="CloudDrawingsDialog__empty">
          No saved versions found for this drawing yet.
        </div>
      ) : (
        <div className="CloudDrawingsDialog__history-grid">
          <div
            className="CloudDrawingsDialog__history-list"
            data-testid="version-history-list"
            aria-label="Saved versions"
          >
            {groups.map((group) => {
              const showDayHeading = group.dayKey !== lastDayKey;
              lastDayKey = group.dayKey;
              const isExpanded = expandedBursts.has(group.id);
              return (
                <div
                  key={group.id}
                  className="CloudDrawingsDialog__version-group"
                >
                  {showDayHeading && (
                    <div className="CloudDrawingsDialog__version-day">
                      {group.dayLabel}
                    </div>
                  )}
                  {renderVersionItem(group.head)}
                  {group.older.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="CloudDrawingsDialog__burst-toggle"
                        data-testid="version-burst-toggle"
                        aria-expanded={isExpanded}
                        onClick={() => toggleBurst(group.id)}
                      >
                        {isExpanded
                          ? `Hide ${group.older.length} earlier in this burst`
                          : `+${group.older.length} earlier in this burst`}
                      </button>
                      {isExpanded &&
                        group.older.map((older) =>
                          renderVersionItem(older, true),
                        )}
                    </>
                  )}
                </div>
              );
            })}
          </div>

          <div className="CloudDrawingsDialog__history-preview">
            {selectedVersion && (
              <>
                <div className="CloudDrawingsDialog__history-meta">
                  <strong>
                    {selectedVersion.isCurrentVersion
                      ? "Current version"
                      : "Snapshot"}
                  </strong>
                  <span>
                    {formatVersionTime(selectedVersion.updatedAt)} ·{" "}
                    {formatWhen(selectedVersion.updatedAt)} ·{" "}
                    {formatSize(selectedVersion.size)}
                  </span>
                </div>
                <VersionPreviewCanvas
                  sceneText={previewText}
                  loading={previewLoading}
                  error={previewError}
                  darkMode={darkMode}
                  label={`Read-only preview of "${
                    drawing.name
                  }" from ${formatVersionTime(selectedVersion.updatedAt)}`}
                />
                <div className="CloudDrawingsDialog__history-actions">
                  <button
                    type="button"
                    className="CloudDrawingsDialog__btn-primary"
                    data-testid="version-restore-btn"
                    disabled={effectiveBusy || selectedVersion.isCurrentVersion}
                    onClick={() => void handleRestore()}
                  >
                    {mutating ? "Restoring…" : "Restore this version"}
                  </button>
                  <button
                    type="button"
                    className="CloudDrawingsDialog__btn-secondary"
                    data-testid="version-open-copy-btn"
                    disabled={effectiveBusy || previewLoading || !previewText}
                    onClick={() => void handleOpenCopy()}
                  >
                    Open as new copy
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <p
        className="CloudDrawingsDialog__retention"
        data-testid="version-history-retention"
      >
        {VERSION_RETENTION_NOTICE}
      </p>
    </div>
  );
};
