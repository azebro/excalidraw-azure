import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

import { PERSONAL, PERSONAL_VALUE } from "./cloudDrawingsAtoms";
import { formatSize, formatWhen, toWorkspaceId } from "./cloudDrawingsHelpers";
import { DrawingThumbnail } from "./DrawingThumbnail";

import type { ThumbnailCache } from "./thumbnailCache";
import type {
  ActiveCloudDrawing,
  CloudDrawingInfo,
  Workspace,
} from "../../data/cloudDrawings";

const DRAG_TYPE = "application/x-excalidraw-azure-drawings";

export const DrawingRow = ({
  drawing,
  active,
  busy,
  selected,
  targets,
  viewMode,
  thumbnailCache,
  scrollRoot,
  isDeletingWorkspace,
  onToggleSelected,
  onOpen,
  onMove,
  onRename,
  onDuplicate,
  onHistory,
  onDelete,
  onDragStart,
  onDragEnd,
  onRenameEscape,
}: {
  drawing: CloudDrawingInfo;
  active: ActiveCloudDrawing | null;
  busy: boolean;
  selected: Set<string>;
  targets: Workspace[];
  viewMode: "list" | "grid";
  thumbnailCache: ThumbnailCache;
  scrollRoot: HTMLElement | null;
  isDeletingWorkspace: boolean;
  onToggleSelected: (id: string) => void;
  onOpen: (drawing: CloudDrawingInfo) => void;
  onMove: (ids: string[], workspaceId: string | null) => void;
  onRename: (drawing: CloudDrawingInfo, nextName: string) => void;
  onDuplicate: (drawing: CloudDrawingInfo) => void;
  onHistory: (drawing: CloudDrawingInfo) => void;
  onDelete: (drawing: CloudDrawingInfo) => void;
  onDragStart: (ids: string[]) => void;
  onDragEnd: () => void;
  onRenameEscape: () => void;
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const [draftName, setDraftName] = useState(drawing.name);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Prevents Enter/Escape + subsequent onBlur from double-submitting a PATCH.
  const settledRef = useRef(false);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  const startEditing = () => {
    settledRef.current = false;
    setDraftName(drawing.name);
    setIsEditing(true);
  };

  const cancelEditing = () => {
    if (settledRef.current) {
      return;
    }
    settledRef.current = true;
    setIsEditing(false);
    setDraftName(drawing.name);
  };

  const commitEditing = () => {
    if (settledRef.current) {
      return;
    }
    settledRef.current = true;
    setIsEditing(false);
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== drawing.name) {
      onRename(drawing, trimmed);
    }
  };

  const isSelected = selected.has(drawing.id);
  const thumbnail = (
    <DrawingThumbnail
      drawingId={drawing.id}
      drawingEtag={drawing.etag}
      cache={thumbnailCache}
      scrollRoot={scrollRoot}
      variant={viewMode}
    />
  );

  return (
    <div
      className={clsx("CloudDrawingsDialog__item", {
        "CloudDrawingsDialog__item--active": drawing.id === active?.id,
        "CloudDrawingsDialog__item--selected": isSelected,
        "CloudDrawingsDialog__item--grid": viewMode === "grid",
      })}
      data-testid="cloud-drawing-item"
      data-drawing-id={drawing.id}
      draggable={!busy && !isEditing}
      onDragStart={(event) => {
        if (isEditing) {
          event.preventDefault();
          return;
        }
        const ids = isSelected ? [...selected] : [drawing.id];
        event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
        event.dataTransfer.effectAllowed = "move";
        onDragStart(ids);
      }}
      onDragEnd={onDragEnd}
    >
      <input
        type="checkbox"
        className="CloudDrawingsDialog__item-select"
        checked={isSelected}
        disabled={busy}
        aria-label={`Select "${drawing.name}"`}
        onChange={() => onToggleSelected(drawing.id)}
      />
      {isEditing ? (
        <div className="CloudDrawingsDialog__item-edit">
          {thumbnail}
          <input
            ref={inputRef}
            type="text"
            className="CloudDrawingsDialog__rename-input"
            value={draftName}
            maxLength={120}
            aria-label="Rename drawing"
            data-testid="cloud-drawing-rename-input"
            onChange={(event) => setDraftName(event.target.value)}
            onBlur={commitEditing}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                commitEditing();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.nativeEvent.stopImmediatePropagation();
                onRenameEscape();
                cancelEditing();
              }
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="CloudDrawingsDialog__item-open"
          disabled={busy}
          title={`Open "${drawing.name}"`}
          onClick={() => onOpen(drawing)}
        >
          {thumbnail}
          <span className="CloudDrawingsDialog__item-text">
            <span className="CloudDrawingsDialog__item-name">
              {drawing.name}
            </span>
            <span className="CloudDrawingsDialog__item-meta">
              {drawing.id === active?.id ? "Open now · " : ""}
              {formatWhen(drawing.updatedAt)} · {formatSize(drawing.size)}
            </span>
          </span>
        </button>
      )}
      <div className="CloudDrawingsDialog__item-controls">
        <select
          className="CloudDrawingsDialog__item-move"
          value=""
          disabled={busy}
          aria-label={`Move "${drawing.name}" to`}
          title="Move to another workspace"
          onChange={(event) =>
            onMove([drawing.id], toWorkspaceId(event.target.value))
          }
        >
          <option value="" disabled>
            Move to…
          </option>
          <option value={PERSONAL_VALUE} disabled={!drawing.workspaceId}>
            {PERSONAL}
          </option>
          {targets.map((ws) => (
            <option
              key={ws.id}
              value={ws.id}
              disabled={ws.id === drawing.workspaceId}
            >
              {ws.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action"
          disabled={busy || isDeletingWorkspace}
          aria-label={`Duplicate "${drawing.name}"`}
          title={
            isDeletingWorkspace
              ? "Cannot duplicate while its workspace is being deleted"
              : `Duplicate "${drawing.name}"`
          }
          data-testid="cloud-drawing-duplicate"
          onClick={() => onDuplicate(drawing)}
        >
          Duplicate
        </button>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action"
          disabled={busy}
          aria-label={`Version history for "${drawing.name}"`}
          title={`Version history for "${drawing.name}"`}
          data-testid="cloud-drawing-history"
          onClick={() => onHistory(drawing)}
        >
          History
        </button>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action"
          disabled={busy || isEditing}
          aria-label={`Rename "${drawing.name}"`}
          title={`Rename "${drawing.name}"`}
          onClick={startEditing}
        >
          Rename
        </button>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
          disabled={busy}
          aria-label={`Delete "${drawing.name}"`}
          title={`Delete "${drawing.name}"`}
          onMouseDown={() => {
            if (isEditing) {
              cancelEditing();
            }
          }}
          onClick={() => onDelete(drawing)}
        >
          Delete
        </button>
      </div>
    </div>
  );
};
