import clsx from "clsx";
import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import { TextField } from "@excalidraw/excalidraw/components/TextField";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getCloudDrawing } from "../../data/cloudDrawings";
import {
  executeBackupImport,
  exportLibraryZip,
  planBackupImport,
} from "../../data/zipBackup";

import { ActiveDrawingBanner } from "./ActiveDrawingBanner";
import { BackupImportPreview } from "./BackupImportPreview";
import { DEFAULT_NAME, PERSONAL, PERSONAL_VALUE } from "./cloudDrawingsAtoms";
import {
  errorMessage,
  formatSize,
  groupDrawings,
  plural,
  toWorkspaceId,
} from "./cloudDrawingsHelpers";
import { gridViewIcon, listViewIcon, userIcon } from "./cloudDrawingsIcons";
import { DrawingRow } from "./DrawingRow";
import { TrashView } from "./TrashView";
import { VersionHistoryView } from "./VersionHistoryView";
import { WorkspacesManager } from "./WorkspacesManager";

import type { SaveState } from "./cloudDrawingsAtoms";
import type { SortOrder } from "./cloudDrawingsHelpers";
import type { ThumbnailCache } from "./thumbnailCache";
import type {
  ActiveCloudDrawing,
  CloudDrawingInfo,
  CloudUser,
  MoveResult,
  Workspace,
} from "../../data/cloudDrawings";
import type { ImportPlan } from "../../data/zipBackup";

export const CloudDrawingsDialog = (props: {
  onClose: () => void;
  active: ActiveCloudDrawing | null;
  saveState: SaveState;
  workspaces: Workspace[] | null;
  currentUser: CloudUser | null;
  signingOut: boolean;
  darkMode: boolean;
  defaultName: string;
  onOpen: (info: CloudDrawingInfo) => Promise<boolean>;
  onSaveAsNew: (name: string, workspaceId: string | null) => Promise<void>;
  onStartBlank: () => Promise<boolean>;
  onNewDrawingIn: (
    workspaceId: string | null,
    name: string,
  ) => Promise<boolean>;
  onRename: (info: CloudDrawingInfo, name: string) => Promise<CloudDrawingInfo>;
  onDuplicate: (info: CloudDrawingInfo) => Promise<CloudDrawingInfo>;
  onRestoreVersion: (
    drawing: CloudDrawingInfo,
    versionId: string,
  ) => Promise<CloudDrawingInfo | null>;
  onOpenVersionAsCopy: (
    drawing: CloudDrawingInfo,
    sceneText: string,
    copyName: string,
  ) => Promise<boolean>;
  onFlushActiveIfPending: () => Promise<boolean>;
  onDelete: (info: CloudDrawingInfo) => Promise<void>;
  onMove: (ids: string[], workspaceId: string | null) => Promise<MoveResult>;
  onLoadDrawings: () => Promise<CloudDrawingInfo[]>;
  onRefreshWorkspaces: () => Promise<Workspace[]>;
  onRefreshUser: () => Promise<CloudUser>;
  onCreateWorkspace: (name: string) => Promise<Workspace>;
  onCreateDrawingRaw: (
    name: string,
    sceneJSON: string,
    workspaceId: string | null,
  ) => Promise<CloudDrawingInfo>;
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
  thumbnailCache: ThumbnailCache;
  onInvalidateThumbnail: (id: string) => void;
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
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [backupProgress, setBackupProgress] = useState("");
  const [backupInFlight, setBackupInFlight] = useState(false);
  const [importPlan, setImportPlan] = useState<ImportPlan | null>(null);
  const [newName, setNewName] = useState(props.defaultName);
  const [saveTarget, setSaveTarget] = useState(PERSONAL_VALUE);
  const [view, setView] = useState<
    "drawings" | "workspaces" | "trash" | "history"
  >("drawings");
  const [historyDrawing, setHistoryDrawing] = useState<CloudDrawingInfo | null>(
    null,
  );
  const [mutationInFlight, setMutationInFlight] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<SortOrder>("updated");
  const [viewMode, setViewMode] = useState<"list" | "grid">(() => {
    try {
      return localStorage.getItem("excalidraw-azure-drawings-view") === "grid"
        ? "grid"
        : "list";
    } catch {
      return "list";
    }
  });
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  // Collapse state lives only as long as the dialog is open.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState<string[] | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Workspace | null>(null);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [workspacesFailed, setWorkspacesFailed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const escapeSuppressedRef = useRef(false);
  const effectiveBusy =
    busy || signingOut || backupInFlight || mutationInFlight;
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
    setNotice("");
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
  const isSearching = searchQuery.trim().length > 0;
  const groups = useMemo(
    () =>
      groupDrawings(drawings ?? [], workspaces, {
        query: searchQuery,
        sort: sortOrder,
      }),
    [drawings, workspaces, searchQuery, sortOrder],
  );
  const visibleIds = useMemo(() => {
    const set = new Set<string>();
    for (const group of groups) {
      for (const d of group.drawings) {
        set.add(d.id);
      }
    }
    return set;
  }, [groups]);

  // Prune selection when a search filter hides previously selected rows so
  // bulk move and drag-and-drop never operate on hidden drawings.
  useEffect(() => {
    if (!isSearching) {
      return;
    }
    setSelected((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (visibleIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [isSearching, visibleIds]);

  const totalBytes = useMemo(
    () => (drawings ?? []).reduce((sum, d) => sum + (d.size || 0), 0),
    [drawings],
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

  const handleExportZip = async () => {
    if (effectiveBusy || !drawings || drawings.length === 0) {
      return;
    }
    setError("");
    setNotice("");
    setBackupInFlight(true);
    try {
      const synced = await props.onFlushActiveIfPending();
      if (
        !synced &&
        active &&
        !window.confirm(
          `Your latest changes to "${active.name}" could not be saved yet. Export the last saved server version instead?`,
        )
      ) {
        return;
      }
      const result = await exportLibraryZip(
        drawings,
        workspaces,
        async (id) => (await getCloudDrawing(id)).blob.text(),
        (progress) => {
          setBackupProgress(
            progress.total > 0
              ? `Exporting ${progress.done} / ${progress.total}…`
              : "Preparing archive…",
          );
        },
      );
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setNotice(
        `Exported ${plural(result.drawingCount, "drawing")} to ${
          result.filename
        }.`,
      );
    } catch (err) {
      setError(`Export failed: ${errorMessage(err)}`);
    } finally {
      setBackupProgress("");
      setBackupInFlight(false);
    }
  };

  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || effectiveBusy) {
      return;
    }
    const files = Array.from(fileList);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    setError("");
    setNotice("");
    setBackupInFlight(true);
    setBackupProgress("Reading selected file(s)…");
    try {
      const plan = await planBackupImport(files, drawings ?? [], workspaces);
      setImportPlan(plan);
    } catch (err) {
      setError(`Could not read import file: ${errorMessage(err)}`);
    } finally {
      setBackupProgress("");
      setBackupInFlight(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!importPlan || effectiveBusy) {
      return;
    }
    setError("");
    setNotice("");
    setBackupInFlight(true);
    try {
      const result = await executeBackupImport(
        importPlan,
        {
          createWorkspace: props.onCreateWorkspace,
          refreshWorkspaces: props.onRefreshWorkspaces,
          createDrawing: props.onCreateDrawingRaw,
        },
        (progress) => {
          setBackupProgress(`Importing ${progress.done} / ${progress.total}…`);
        },
      );
      setImportPlan(null);
      await refresh();
      if (result.failed.length > 0) {
        setError(
          `Imported ${plural(result.imported, "drawing")}, but ${plural(
            result.failed.length,
            "drawing",
          )} failed: ${result.failed
            .slice(0, 5)
            .map((f) => `"${f.name}" (${f.error})`)
            .join(", ")}${
            result.failed.length > 5
              ? ` …and ${result.failed.length - 5} more`
              : ""
          }.`,
        );
      } else {
        setNotice(
          `Imported ${plural(result.imported, "drawing")}${
            result.workspacesCreated > 0
              ? ` and created ${plural(result.workspacesCreated, "workspace")}`
              : ""
          }.`,
        );
      }
    } catch (err) {
      setError(`Import failed: ${errorMessage(err)}`);
    } finally {
      setBackupProgress("");
      setBackupInFlight(false);
    }
  };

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

  const selectVisible = () => {
    setSelected(new Set(visibleIds));
  };

  const toggleCollapsed = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });

  const handleRenameEscape = useCallback(() => {
    escapeSuppressedRef.current = true;
    window.setTimeout(() => {
      escapeSuppressedRef.current = false;
    }, 0);
  }, []);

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

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const handleViewModeChange = (next: "list" | "grid") => {
    setViewMode(next);
    try {
      localStorage.setItem("excalidraw-azure-drawings-view", next);
    } catch {}
  };

  const drawingsView = (
    <>
      <div className="CloudDrawingsDialog__filters">
        <div className="CloudDrawingsDialog__search-wrap">
          <input
            type="search"
            className="CloudDrawingsDialog__search"
            value={searchQuery}
            placeholder="Search drawings or workspaces…"
            aria-label="Search drawings or workspaces"
            data-testid="cloud-drawings-search"
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              data-testid="cloud-drawings-search-clear"
              onClick={() => setSearchQuery("")}
            >
              Clear
            </button>
          )}
        </div>
        <select
          className="CloudDrawingsDialog__sort"
          value={sortOrder}
          aria-label="Sort drawings"
          data-testid="cloud-drawings-sort"
          onChange={(event) => setSortOrder(event.target.value as SortOrder)}
        >
          <option value="updated">Last modified</option>
          <option value="name">Name (A–Z)</option>
        </select>
        <div
          className="CloudDrawingsDialog__view-toggle"
          role="group"
          aria-label="View mode"
        >
          <button
            type="button"
            className={clsx("CloudDrawingsDialog__view-btn", {
              "CloudDrawingsDialog__view-btn--active": viewMode === "list",
            })}
            aria-label="List view"
            aria-pressed={viewMode === "list"}
            title="List view"
            data-testid="cloud-drawings-view-list"
            onClick={() => handleViewModeChange("list")}
          >
            {listViewIcon}
          </button>
          <button
            type="button"
            className={clsx("CloudDrawingsDialog__view-btn", {
              "CloudDrawingsDialog__view-btn--active": viewMode === "grid",
            })}
            aria-label="Grid view"
            aria-pressed={viewMode === "grid"}
            title="Grid view"
            data-testid="cloud-drawings-view-grid"
            onClick={() => handleViewModeChange("grid")}
          >
            {gridViewIcon}
          </button>
        </div>
      </div>

      {drawings !== null && (
        <div className="CloudDrawingsDialog__meta-bar">
          <span
            className="CloudDrawingsDialog__summary"
            data-testid="cloud-drawings-summary"
          >
            {drawings.length === 0
              ? "0 drawings"
              : `${plural(drawings.length, "drawing")} · ${formatSize(
                  totalBytes,
                )}`}
          </span>
          <div className="CloudDrawingsDialog__backup-actions">
            {visibleIds.size > 0 && (
              <button
                type="button"
                className="CloudDrawingsDialog__item-action"
                disabled={effectiveBusy}
                data-testid="cloud-drawings-select-visible"
                onClick={selectVisible}
              >
                Select visible
              </button>
            )}
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              disabled={effectiveBusy || drawings.length === 0}
              data-testid="cloud-drawings-export-zip"
              onClick={() => void handleExportZip()}
            >
              Export all (.zip)
            </button>
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              disabled={effectiveBusy}
              data-testid="cloud-drawings-import-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              Import (.zip / .excalidraw)
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,.excalidraw,.json"
              multiple
              hidden
              data-testid="cloud-drawings-import-input"
              onChange={(event) => void handleImportFiles(event.target.files)}
            />
          </div>
        </div>
      )}

      {backupProgress && !importPlan && (
        <div className="CloudDrawingsDialog__notice" role="status">
          {backupProgress}
        </div>
      )}

      {importPlan && (
        <BackupImportPreview
          plan={importPlan}
          busy={effectiveBusy}
          progressText={backupProgress}
          onConfirm={() => void handleConfirmImport()}
          onCancel={() => setImportPlan(null)}
        />
      )}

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
        ref={setListEl}
        className="CloudDrawingsDialog__list CloudDrawingsDialog__list--scroll"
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
        ) : isSearching && groups.length === 0 ? (
          <div className="CloudDrawingsDialog__empty">
            No drawings match "{searchQuery.trim()}".{" "}
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              onClick={() => setSearchQuery("")}
            >
              Clear search
            </button>
          </div>
        ) : (
          groups.map((group) => {
            const isCollapsed = !isSearching && collapsed.has(group.key);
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
                    <div
                      className={clsx("CloudDrawingsDialog__group-items", {
                        "CloudDrawingsDialog__group-items--grid":
                          viewMode === "grid",
                      })}
                    >
                      {group.drawings.map((drawing) => (
                        <DrawingRow
                          key={drawing.id}
                          drawing={drawing}
                          active={active}
                          busy={effectiveBusy}
                          selected={selectedSet}
                          targets={targets}
                          viewMode={viewMode}
                          thumbnailCache={props.thumbnailCache}
                          scrollRoot={listEl}
                          isDeletingWorkspace={Boolean(
                            group.workspace?.deleteMode,
                          )}
                          onToggleSelected={toggleSelected}
                          onOpen={(d) =>
                            run(async () => {
                              if (await props.onOpen(d)) {
                                props.onClose();
                              }
                            })
                          }
                          onMove={move}
                          onRename={(d, nextName) =>
                            run(async () => {
                              try {
                                await props.onRename(d, nextName);
                              } finally {
                                await refresh();
                              }
                            })
                          }
                          onDuplicate={(d) =>
                            run(async () => {
                              const created = await props.onDuplicate(d);
                              await refresh();
                              if (created.id !== d.id) {
                                setNotice(`Duplicated "${d.name}".`);
                              }
                            })
                          }
                          onHistory={(d) => {
                            setError("");
                            setNotice("");
                            setHistoryDrawing(d);
                            setView("history");
                          }}
                          onDelete={(d) => {
                            if (
                              window.confirm(
                                `Delete "${d.name}" from My drawings?${
                                  d.id === active?.id
                                    ? " The canvas keeps its content but will no longer be saved."
                                    : ""
                                }`,
                              )
                            ) {
                              run(async () => {
                                await props.onDelete(d);
                                await refresh();
                              });
                            }
                          }}
                          onDragStart={setDragging}
                          onDragEnd={() => {
                            setDragging(null);
                            setDropTarget(null);
                          }}
                          onRenameEscape={handleRenameEscape}
                        />
                      ))}
                    </div>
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
      size={
        view === "history" || (view === "drawings" && viewMode === "grid")
          ? "wide"
          : "regular"
      }
      onCloseRequest={() => {
        if (escapeSuppressedRef.current || backupInFlight || mutationInFlight) {
          return;
        }
        props.onClose();
      }}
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

      {view !== "history" && (
        <>
          <p className="CloudDrawingsDialog__intro">
            Drawings saved here are stored in your organisation's Azure storage,
            visible only to you, and available from any browser you sign in
            from. While a drawing is open, changes are saved automatically.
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
        </>
      )}

      {error && (
        <div className="CloudDrawingsDialog__error" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <div className="CloudDrawingsDialog__notice" role="status">
          {notice}
        </div>
      )}

      <div className="CloudDrawingsDialog__toolbar">
        <span className="CloudDrawingsDialog__toolbar-title">
          {view === "history" && historyDrawing
            ? `Version history: ${historyDrawing.name}`
            : view === "trash"
            ? "Recently deleted"
            : view === "workspaces"
            ? "Workspaces"
            : "Drawings"}
        </span>
        <div className="CloudDrawingsDialog__toolbar-tabs">
          {view === "history" ? (
            <button
              type="button"
              className="CloudDrawingsDialog__item-action"
              disabled={effectiveBusy}
              onClick={() => {
                setError("");
                setNotice("");
                setHistoryDrawing(null);
                setView("drawings");
              }}
            >
              Back to drawings
            </button>
          ) : (
            <>
              <button
                type="button"
                className={`CloudDrawingsDialog__item-action${
                  view === "drawings"
                    ? " CloudDrawingsDialog__item-action--active"
                    : ""
                }`}
                disabled={effectiveBusy}
                aria-pressed={view === "drawings"}
                onClick={() => {
                  setConfirmDelete(null);
                  setView("drawings");
                }}
              >
                Drawings
              </button>
              <button
                type="button"
                className={`CloudDrawingsDialog__item-action${
                  view === "workspaces"
                    ? " CloudDrawingsDialog__item-action--active"
                    : ""
                }`}
                disabled={effectiveBusy}
                aria-pressed={view === "workspaces"}
                onClick={() => {
                  setConfirmDelete(null);
                  setView("workspaces");
                }}
              >
                Workspaces
              </button>
              <button
                type="button"
                className={`CloudDrawingsDialog__item-action${
                  view === "trash"
                    ? " CloudDrawingsDialog__item-action--active"
                    : ""
                }`}
                disabled={effectiveBusy}
                aria-pressed={view === "trash"}
                data-testid="cloud-drawings-tab-trash"
                onClick={() => {
                  setConfirmDelete(null);
                  setView("trash");
                }}
              >
                Recently deleted
              </button>
            </>
          )}
        </div>
      </div>

      {view === "drawings" ? (
        drawingsView
      ) : view === "workspaces" ? (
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
      ) : view === "trash" ? (
        <TrashView
          busy={effectiveBusy}
          onRestored={async (restored) => {
            props.onInvalidateThumbnail(restored.id);
            await refresh();
          }}
          onMutationStateChange={setMutationInFlight}
        />
      ) : historyDrawing ? (
        <VersionHistoryView
          drawing={historyDrawing}
          isActive={historyDrawing.id === active?.id}
          busy={effectiveBusy}
          darkMode={props.darkMode}
          onRestoreVersion={async (drawing, versionId) => {
            const updated = await props.onRestoreVersion(drawing, versionId);
            if (updated) {
              setHistoryDrawing((current) =>
                current && current.id === updated.id
                  ? { ...current, ...updated }
                  : current,
              );
              await refresh();
            }
            return updated;
          }}
          onOpenAsCopy={async (drawing, sceneText, copyName) => {
            const opened = await props.onOpenVersionAsCopy(
              drawing,
              sceneText,
              copyName,
            );
            if (opened) {
              props.onClose();
            }
            return opened;
          }}
          onMutationStateChange={setMutationInFlight}
        />
      ) : null}
    </Dialog>
  );
};
