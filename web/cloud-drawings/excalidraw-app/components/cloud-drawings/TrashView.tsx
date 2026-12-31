import { useCallback, useEffect, useRef, useState } from "react";

import {
  listTrashedDrawings,
  restoreTrashedDrawing,
} from "../../data/cloudDrawings";

import { errorMessage, formatSize, formatWhen } from "./cloudDrawingsHelpers";
import { TRASH_RETENTION_NOTICE } from "./versionHistoryHelpers";

import type {
  CloudDrawingInfo,
  TrashedDrawingInfo,
} from "../../data/cloudDrawings";

const isAbort = (err: unknown, signal: AbortSignal) =>
  signal.aborted || (err instanceof Error && err.name === "AbortError");

export const TrashView = ({
  busy,
  onRestored,
  onMutationStateChange,
}: {
  busy: boolean;
  onRestored: (drawing: CloudDrawingInfo) => Promise<void>;
  onMutationStateChange: (inFlight: boolean) => void;
}) => {
  const [items, setItems] = useState<TrashedDrawingInfo[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError("");
    try {
      const list = await listTrashedDrawings(signal);
      if (!signal?.aborted) {
        setItems(list);
      }
    } catch (err) {
      if (signal && isAbort(err, signal)) {
        return;
      }
      setError(errorMessage(err));
      setItems((current) => current ?? []);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleRestore = async (item: TrashedDrawingInfo) => {
    if (busy || restoringId) {
      return;
    }
    setError("");
    setNotice("");
    setRestoringId(item.id);
    onMutationStateChange(true);
    try {
      const restored = await restoreTrashedDrawing(item.id);
      setItems((current) =>
        current ? current.filter((d) => d.id !== item.id) : [],
      );
      setNotice(`Restored "${restored.name}" to Personal.`);
      await onRestored(restored);
      window.setTimeout(() => noticeRef.current?.focus(), 0);
    } catch (err) {
      setError(errorMessage(err));
      void load();
    } finally {
      setRestoringId(null);
      onMutationStateChange(false);
    }
  };

  const effectiveBusy = busy || restoringId !== null;

  return (
    <div className="CloudDrawingsDialog__trash" data-testid="cloud-trash-view">
      {error && (
        <div className="CloudDrawingsDialog__error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div
          ref={noticeRef}
          tabIndex={-1}
          className="CloudDrawingsDialog__notice"
          role="status"
        >
          {notice}
        </div>
      )}

      <div className="CloudDrawingsDialog__list" aria-busy={items === null}>
        {items === null ? (
          <div className="CloudDrawingsDialog__empty">
            Loading recently deleted drawings…
          </div>
        ) : items.length === 0 ? (
          <div className="CloudDrawingsDialog__empty">
            No recently deleted drawings.
          </div>
        ) : (
          items.map((item) => (
            <div
              key={item.id}
              className="CloudDrawingsDialog__item"
              data-testid="cloud-trash-item"
              data-drawing-id={item.id}
            >
              <div className="CloudDrawingsDialog__workspace-text">
                <span className="CloudDrawingsDialog__item-name">
                  {item.name}
                </span>
                <span className="CloudDrawingsDialog__item-meta">
                  {item.deletedAt
                    ? `Deleted ${formatWhen(item.deletedAt)}`
                    : `Last edited ${formatWhen(item.updatedAt)}`}{" "}
                  · {formatSize(item.size)}
                </span>
              </div>
              <button
                type="button"
                className="CloudDrawingsDialog__item-action"
                data-testid="cloud-trash-restore"
                disabled={effectiveBusy}
                aria-label={`Restore "${item.name}"`}
                onClick={() => void handleRestore(item)}
              >
                {restoringId === item.id ? "Restoring…" : "Restore"}
              </button>
            </div>
          ))
        )}
      </div>

      <p
        className="CloudDrawingsDialog__retention"
        data-testid="trash-retention"
      >
        {TRASH_RETENTION_NOTICE}
      </p>
    </div>
  );
};
