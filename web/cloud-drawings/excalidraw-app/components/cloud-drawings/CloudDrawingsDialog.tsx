import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import { TextField } from "@excalidraw/excalidraw/components/TextField";
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ActiveDrawingBanner } from "./ActiveDrawingBanner";
import { DEFAULT_NAME, PERSONAL, PERSONAL_VALUE } from "./cloudDrawingsAtoms";
import {
  errorMessage,
  formatSize,
  formatWhen,
  groupDrawings,
  plural,
  toWorkspaceId,
} from "./cloudDrawingsHelpers";
import { userIcon } from "./cloudDrawingsIcons";
import { WorkspacesManager } from "./WorkspacesManager";

import type { SaveState } from "./cloudDrawingsAtoms";
import type {
  ActiveCloudDrawing,
  CloudDrawingInfo,
  CloudUser,
  MoveResult,
  Workspace,
} from "../../data/cloudDrawings";

const DRAG_TYPE = "application/x-excalidraw-azure-drawings";

export const CloudDrawingsDialog = (props: {
  onClose: () => void;
  active: ActiveCloudDrawing | null;
  saveState: SaveState;
  workspaces: Workspace[] | null;
  currentUser: CloudUser | null;
  signingOut: boolean;
  defaultName: string;
  onOpen: (info: CloudDrawingInfo) => Promise<boolean>;
  onSaveAsNew: (name: string, workspaceId: string | null) => Promise<void>;
  onStartBlank: () => Promise<boolean>;
  onNewDrawingIn: (
    workspaceId: string | null,
    name: string,
  ) => Promise<boolean>;
  onRename: (info: CloudDrawingInfo, name: string) => Promise<CloudDrawingInfo>;
  onDelete: (info: CloudDrawingInfo) => Promise<void>;
  onMove: (ids: string[], workspaceId: string | null) => Promise<MoveResult>;
  onLoadDrawings: () => Promise<CloudDrawingInfo[]>;
  onRefreshWorkspaces: () => Promise<Workspace[]>;
  onRefreshUser: () => Promise<CloudUser>;
  onCreateWorkspace: (name: string) => Promise<Workspace>;
  onRenameWorkspace: (ws: Workspace, name: string) => Promise<Workspace>;
  onDeleteWorkspace: (
    ws: Workspace,
    mode?: "delete" | "unassign",
  ) => Promise<void>;
  onDetach: () => void;
  onRetry: () => Promise<void>;
  onResolveConflict: (
    choice: "overwrite" | "reload" | "copy",
    copyName: string,
  ) => Promise<void>;
  onSignOut: () => Promise<void>;
}) => {
  const {
    active,
    saveState,
    currentUser,
    signingOut,
    onLoadDrawings,
    onRefreshWorkspaces,
    onRefreshUser,
  } = props;
  const workspaces = useMemo(() => props.workspaces ?? [], [props.workspaces]);
  const [drawings, setDrawings] = useState<CloudDrawingInfo[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState(props.defaultName);
  const [saveTarget, setSaveTarget] = useState(PERSONAL_VALUE);
  const [view, setView] = useState<"drawings" | "workspaces">("drawings");
  // Collapse state lives only as long as the dialog is open.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState<string[] | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Workspace | null>(null);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [workspacesFailed, setWorkspacesFailed] = useState(false);
  const effectiveBusy = busy || signingOut;
  // Without the workspace list, grouping would wrongly show every drawing
  // under Personal, so the list waits until it has loaded.
  const workspacesUnavailable = props.workspaces === null && workspacesFailed;

  const refresh = useCallback(async () => {
    const [drawingsResult, workspacesResult] = await Promise.allSettled([
      onLoadDrawings(),
      onRefreshWorkspaces(),
    ]);
    // On failure the last loaded workspaces (if any) stay in use.
    setWorkspacesFailed(workspacesResult.status === "rejected");
    if (drawingsResult.status === "fulfilled") {
      const list = drawingsResult.value;
      setDrawings(list);
      const ids = new Set(list.map((d) => d.id));
      setSelected(
        (current) => new Set([...current].filter((id) => ids.has(id))),
      );
    } else {
      setError(errorMessage(drawingsResult.reason));
      setDrawings((current) => current ?? []);
    }
  }, [onLoadDrawings, onRefreshWorkspaces]);

  useEffect(() => {
    refresh();
    if (!currentUser) {
      onRefreshUser().catch(() => undefined);
    }
    // Only on open; later refreshes follow the dialog's own actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (action: () => Promise<unknown> | unknown) => {
    setError("");
    setBusy(true);
    try {
      return await action();
    } catch (error) {
      setError(errorMessage(error));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const targets = workspaces.filter((ws) => !ws.deleteMode);
  const groups = useMemo(
    () => groupDrawings(drawings ?? [], workspaces),
    [drawings, workspaces],
  );
  const shownGroups = new Set(groups.map((group) => group.key));
  const emptyTargets = targets.filter((ws) => !shownGroups.has(ws.id));
  const countIn = (workspaceId: string) =>
    (drawings ?? []).filter((d) => d.workspaceId === workspaceId).length;
  const nameOf = (id: string) => drawings?.find((d) => d.id === id)?.name ?? id;
  const effectiveSaveTarget =
    saveTarget === PERSONAL_VALUE || targets.some((ws) => ws.id === saveTarget)
      ? saveTarget
      : PERSONAL_VALUE;

  const move = (ids: string[], workspaceId: string | null) =>
    run(async () => {
      try {
        const result = await props.onMove(ids, workspaceId);
        const moved = new Set(result.moved);
        setSelected(
          (current) => new Set([...current].filter((id) => !moved.has(id))),
        );
        if (result.failed.length) {
          setError(
            `Could not move ${result.failed.length} of ${plural(
              ids.length,
              "drawing",
            )}: ${result.failed
              .map((f) => `"${nameOf(f.id)}" (${f.error})`)
              .join(", ")}. The others were moved.`,
          );
        }
      } finally {
        await refresh();
      }
    });

  const saveAsNew = () =>
    !effectiveBusy &&
    run(async () => {
      await props.onSaveAsNew(newName, toWorkspaceId(effectiveSaveTarget));
      await refresh();
    });

  const newDrawingIn = (workspaceId: string | null, where: string) => {
    const name = window.prompt(
      `Name of the new drawing in ${where}`,
      DEFAULT_NAME,
    );
    if (name === null) {
      return;
    }
    run(async () => {
      if (await props.onNewDrawingIn(workspaceId, name)) {
        props.onClose();
      }
    });
  };

  const toggleSelected = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });

  const toggleCollapsed = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });

  // Drag and drop: rows are dragged onto group headers or onto the empty
  // workspaces shown while dragging. Events are stopped here so the
  // editor's own drop handler (scene files) never sees them.
  const dropProps = (key: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!dragging) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setDropTarget(key);
    },
    onDragLeave: () =>
      setDropTarget((current) => (current === key ? null : current)),
    onDrop: (event: React.DragEvent) => {
      if (!dragging) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const ids = dragging;
      setDragging(null);
      setDropTarget(null);
      move(ids, toWorkspaceId(key));
    },
    "data-drop-target": dropTarget === key ? "true" : undefined,
  });

  const moveOptions = (current: string | null | undefined) => (
    <>
      <option value="" disabled>
        Move to…
      </option>
      <option value={PERSONAL_VALUE} disabled={!current}>
        {PERSONAL}
      </option>
      {targets.map((ws) => (
        <option key={ws.id} value={ws.id} disabled={ws.id === current}>
          {ws.name}
        </option>
      ))}
    </>
  );

  const renderRow = (drawing: CloudDrawingInfo) => (
    <div
      key={drawing.id}
      className={clsx("CloudDrawingsDialog__item", {
        "CloudDrawingsDialog__item--active": drawing.id === active?.id,
        "CloudDrawingsDialog__item--selected": selected.has(drawing.id),
      })}
      data-testid="cloud-drawing-item"
      data-drawing-id={drawing.id}
      draggable={!effectiveBusy}
      onDragStart={(event) => {
        const ids = selected.has(drawing.id) ? [...selected] : [drawing.id];
        event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
        event.dataTransfer.effectAllowed = "move";
        setDragging(ids);
      }}
      onDragEnd={() => {
        setDragging(null);
        setDropTarget(null);
      }}
    >
      <input
        type="checkbox"
        className="CloudDrawingsDialog__item-select"
        checked={selected.has(drawing.id)}
        disabled={effectiveBusy}
        aria-label={`Select "${drawing.name}"`}
        onChange={() => toggleSelected(drawing.id)}
      />
      <button
        type="button"
        className="CloudDrawingsDialog__item-open"
        disabled={effectiveBusy}
        title={`Open "${drawing.name}"`}
        onClick={() =>
          run(async () => {
            if (await props.onOpen(drawing)) {
              props.onClose();
            }
          })
        }
      >
        <span className="CloudDrawingsDialog__item-name">{drawing.name}</span>
        <span className="CloudDrawingsDialog__item-meta">
          {drawing.id === active?.id ? "Open now · " : ""}
          {formatWhen(drawing.updatedAt)} · {formatSize(drawing.size)}
        </span>
      </button>
      <select
        className="CloudDrawingsDialog__item-move"
        value=""
        disabled={effectiveBusy}
        aria-label={`Move "${drawing.name}" to`}
        title="Move to another workspace"
        onChange={(event) =>
          move([drawing.id], toWorkspaceId(event.target.value))
        }
      >
        {moveOptions(drawing.workspaceId)}
      </select>
      <button
        type="button"
        className="CloudDrawingsDialog__item-action"
        disabled={effectiveBusy}
        onClick={() => {
          const name = window.prompt("Rename drawing", drawing.name);
          if (name !== null && name.trim() && name !== drawing.name) {
            run(async () => {
              try {
                await props.onRename(drawing, name);
              } finally {
                await refresh();
              }
            });
          }
        }}
      >
        Rename
      </button>
      <button
        type="button"
        className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
        disabled={effectiveBusy}
        onClick={() => {
          if (
            window.confirm(
              `Delete "${drawing.name}" from My drawings?${
                drawing.id === active?.id
                  ? " The canvas keeps its content but will no longer be saved."
                  : ""
              }`,
            )
          ) {
            run(async () => {
              await props.onDelete(drawing);
              await refresh();
            });
          }
        }}
      >
        Delete
      </button>
    </div>
  );

  const drawingsView = (
    <>
      {selected.size > 0 && props.workspaces !== null && (
        <div
          className="CloudDrawingsDialog__bulk"
          data-testid="cloud-drawings-bulk"
        >
          <span>{selected.size} selected</span>
          <select
            className="CloudDrawingsDialog__item-move"
            value=""
            disabled={effectiveBusy}
            aria-label="Move selected drawings to"
            onChange={(event) =>
              move([...selected], toWorkspaceId(event.target.value))
            }
          >
            <option value="" disabled>
              Move to…
            </option>
            <option value={PERSONAL_VALUE}>{PERSONAL}</option>
            {targets.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="CloudDrawingsDialog__item-action"
            disabled={effectiveBusy}
            onClick={() => setSelected(new Set())}
          >
            Clear selection
          </button>
        </div>
      )}

      {dragging && emptyTargets.length > 0 && (
        <div className="CloudDrawingsDialog__drop-strip">
          <span>Drop on a workspace:</span>
          {emptyTargets.map((ws) => (
            <div
              key={ws.id}
              className="CloudDrawingsDialog__drop-chip"
              data-testid="cloud-drawings-drop-workspace"
              {...dropProps(ws.id)}
            >
              {ws.name}
            </div>
          ))}
        </div>
      )}

      <div
        className="CloudDrawingsDialog__list"
        aria-busy={drawings === null}
        onDragOver={(event) => dragging && event.stopPropagation()}
        onDrop={(event) => {
          if (dragging) {
            event.preventDefault();
            event.stopPropagation();
            setDragging(null);
            setDropTarget(null);
          }
        }}
      >
        {workspacesUnavailable ? (
          <div className="CloudDrawingsDialog__empty" role="alert">
            Your workspaces could not be loaded.{" "}
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              disabled={effectiveBusy}
              onClick={() => run(refresh)}
            >
              Try again
            </button>
          </div>
        ) : drawings === null || props.workspaces === null ? (
          <div className="CloudDrawingsDialog__empty">Loading…</div>
        ) : (
          groups.map((group) => {
            const isCollapsed = collapsed.has(group.key);
            return (
              <section
                key={group.key}
                className="CloudDrawingsDialog__group"
                data-testid="cloud-drawings-group"
                data-group-name={group.name}
              >
                <div
                  className="CloudDrawingsDialog__group-header"
                  {...dropProps(group.key)}
                >
                  <button
                    type="button"
                    className="CloudDrawingsDialog__group-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleCollapsed(group.key)}
                  >
                    <span
                      className="CloudDrawingsDialog__chevron"
                      aria-hidden="true"
                    >
                      {isCollapsed ? "▸" : "▾"}
                    </span>
                    <span className="CloudDrawingsDialog__group-name">
                      {group.name}
                    </span>
                    <span className="CloudDrawingsDialog__group-count">
                      {group.drawings.length}
                    </span>
                  </button>
                  {!group.workspace?.deleteMode && (
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action"
                      disabled={effectiveBusy}
                      onClick={() =>
                        newDrawingIn(group.workspace?.id ?? null, group.name)
                      }
                    >
                      New drawing here
                    </button>
                  )}
                </div>
                {!isCollapsed &&
                  (group.drawings.length === 0 ? (
                    <div className="CloudDrawingsDialog__empty">
                      {drawings.length === 0
                        ? "No saved drawings yet."
                        : "No drawings outside workspaces."}
                    </div>
                  ) : (
                    group.drawings.map(renderRow)
                  ))}
              </section>
            );
          })
        )}
      </div>
    </>
  );

  return (
    <Dialog
      className="CloudDrawingsDialog"
      size="regular"
      onCloseRequest={props.onClose}
      title="My drawings"
    >
      <div
        className="CloudDrawingsDialog__account"
        data-testid="cloud-drawings-account"
      >
        <div className="CloudDrawingsDialog__account-info">
          <span className="CloudDrawingsDialog__account-icon">{userIcon}</span>
          {currentUser?.name ? (
            <span className="CloudDrawingsDialog__account-text">
              Signed in as{" "}
              <strong
                className="CloudDrawingsDialog__account-name"
                data-testid="cloud-drawings-user"
                title={currentUser.name}
              >
                {currentUser.name}
              </strong>
            </span>
          ) : (
            <span
              className="CloudDrawingsDialog__account-text"
              data-testid="cloud-drawings-user"
            >
              Signed in
            </span>
          )}
        </div>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action CloudDrawingsDialog__signout"
          disabled={effectiveBusy}
          onClick={() => void props.onSignOut()}
          data-testid="cloud-drawings-signout"
        >
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      </div>

      <p className="CloudDrawingsDialog__intro">
        Drawings saved here are stored in your organisation's Azure storage,
        visible only to you, and available from any browser you sign in from.
        While a drawing is open, changes are saved automatically.
      </p>

      {active && (
        <ActiveDrawingBanner
          active={active}
          saveState={saveState}
          workspaces={props.workspaces}
          busy={effectiveBusy}
          onResolveConflict={props.onResolveConflict}
          onRetry={props.onRetry}
          onDetach={props.onDetach}
          onRefresh={refresh}
          onClose={props.onClose}
          run={run}
        />
      )}

      <div className="CloudDrawingsDialog__save">
        <div className="CloudDrawingsDialog__save-fields">
          <TextField
            label={active ? "Save a copy as" : "Save the current canvas as"}
            value={newName}
            onChange={setNewName}
            placeholder={DEFAULT_NAME}
            fullWidth
            onKeyDown={(event) => {
              if (event.key === "Enter" && !effectiveBusy) {
                saveAsNew();
              }
            }}
          />
          <label className="CloudDrawingsDialog__save-target">
            <span>in</span>
            <select
              value={effectiveSaveTarget}
              disabled={effectiveBusy}
              aria-label="Save in workspace"
              onChange={(event) => setSaveTarget(event.target.value)}
            >
              <option value={PERSONAL_VALUE}>{PERSONAL}</option>
              {targets.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="CloudDrawingsDialog__save-buttons">
          <FilledButton
            size="large"
            label={active ? "Save copy" : "Save to My drawings"}
            onClick={saveAsNew}
          />
          <FilledButton
            size="large"
            variant="outlined"
            label="New blank drawing"
            onClick={() =>
              !effectiveBusy &&
              run(async () => {
                if (await props.onStartBlank()) {
                  props.onClose();
                }
              })
            }
          />
        </div>
      </div>

      {error && (
        <div className="CloudDrawingsDialog__error" role="alert">
          {error}
        </div>
      )}

      <div className="CloudDrawingsDialog__toolbar">
        <span className="CloudDrawingsDialog__toolbar-title">
          {view === "drawings" ? "Drawings" : "Workspaces"}
        </span>
        <button
          type="button"
          className="CloudDrawingsDialog__item-action"
          disabled={effectiveBusy}
          onClick={() => {
            setConfirmDelete(null);
            setView(view === "drawings" ? "workspaces" : "drawings");
          }}
        >
          {view === "drawings" ? "Manage workspaces" : "Back to drawings"}
        </button>
      </div>

      {view === "drawings" ? (
        drawingsView
      ) : (
        <WorkspacesManager
          workspaces={workspaces}
          busy={effectiveBusy}
          newWorkspaceName={newWorkspaceName}
          onNewWorkspaceNameChange={setNewWorkspaceName}
          confirmDelete={confirmDelete}
          onConfirmDeleteChange={setConfirmDelete}
          countIn={countIn}
          onNewDrawingIn={newDrawingIn}
          onCreateWorkspace={props.onCreateWorkspace}
          onRenameWorkspace={props.onRenameWorkspace}
          onDeleteWorkspace={props.onDeleteWorkspace}
          onRefresh={refresh}
          run={run}
        />
      )}
    </Dialog>
  );
};
