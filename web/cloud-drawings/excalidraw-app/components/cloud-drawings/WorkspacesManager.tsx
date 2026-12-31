import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import { TextField } from "@excalidraw/excalidraw/components/TextField";

import { plural } from "./cloudDrawingsHelpers";

import type { Workspace } from "../../data/cloudDrawings";

export const WorkspacesManager = ({
  workspaces,
  busy,
  newWorkspaceName,
  onNewWorkspaceNameChange,
  confirmDelete,
  onConfirmDeleteChange,
  countIn,
  onNewDrawingIn,
  onCreateWorkspace,
  onRenameWorkspace,
  onDeleteWorkspace,
  onRefresh,
  run,
}: {
  workspaces: Workspace[];
  busy: boolean;
  newWorkspaceName: string;
  onNewWorkspaceNameChange: (value: string) => void;
  confirmDelete: Workspace | null;
  onConfirmDeleteChange: (ws: Workspace | null) => void;
  countIn: (workspaceId: string) => number;
  onNewDrawingIn: (workspaceId: string | null, where: string) => void;
  onCreateWorkspace: (name: string) => Promise<Workspace>;
  onRenameWorkspace: (ws: Workspace, name: string) => Promise<Workspace>;
  onDeleteWorkspace: (
    ws: Workspace,
    mode?: "delete" | "unassign",
  ) => Promise<void>;
  onRefresh: () => Promise<void>;
  run: (action: () => Promise<unknown> | unknown) => Promise<unknown>;
}) => {
  const deleteWorkspace = (ws: Workspace) => {
    const count = countIn(ws.id);
    if (ws.deleteMode) {
      run(async () => {
        await onDeleteWorkspace(ws, "delete");
        await onRefresh();
      });
    } else if (count === 0) {
      if (window.confirm(`Delete the workspace "${ws.name}"?`)) {
        run(async () => {
          try {
            await onDeleteWorkspace(ws);
          } finally {
            await onRefresh();
          }
        });
      }
    } else {
      onConfirmDeleteChange(ws);
    }
  };

  return (
    <div
      className="CloudDrawingsDialog__manage"
      data-testid="cloud-workspaces-manage"
    >
      <div className="CloudDrawingsDialog__manage-create">
        <TextField
          label="New workspace"
          value={newWorkspaceName}
          onChange={onNewWorkspaceNameChange}
          placeholder="Workspace name"
          fullWidth
          onKeyDown={(event) => {
            if (event.key === "Enter" && !busy && newWorkspaceName.trim()) {
              run(async () => {
                await onCreateWorkspace(newWorkspaceName);
                onNewWorkspaceNameChange("");
              });
            }
          }}
        />
        <FilledButton
          size="large"
          label="Create workspace"
          onClick={() =>
            !busy &&
            newWorkspaceName.trim() &&
            run(async () => {
              await onCreateWorkspace(newWorkspaceName);
              onNewWorkspaceNameChange("");
            })
          }
        />
      </div>
      {workspaces.length === 0 ? (
        <div className="CloudDrawingsDialog__empty">
          No workspaces yet. Drawings outside workspaces are listed under
          Personal.
        </div>
      ) : (
        workspaces.map((ws) => {
          const count = countIn(ws.id);
          return (
            <div key={ws.id} className="CloudDrawingsDialog__workspace">
              <div
                className="CloudDrawingsDialog__item"
                data-testid="cloud-workspace-item"
                data-workspace-name={ws.name}
              >
                <div className="CloudDrawingsDialog__workspace-text">
                  <span className="CloudDrawingsDialog__item-name">
                    {ws.name}
                  </span>
                  <span className="CloudDrawingsDialog__item-meta">
                    {ws.deleteMode
                      ? "Deleting didn't finish"
                      : plural(count, "drawing")}
                  </span>
                </div>
                {ws.deleteMode ? (
                  <button
                    type="button"
                    className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
                    disabled={busy}
                    onClick={() => deleteWorkspace(ws)}
                  >
                    Finish deleting
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action"
                      disabled={busy}
                      onClick={() => onNewDrawingIn(ws.id, ws.name)}
                    >
                      New drawing here
                    </button>
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action"
                      disabled={busy}
                      onClick={() => {
                        const name = window.prompt("Rename workspace", ws.name);
                        if (name !== null && name.trim() && name !== ws.name) {
                          run(() => onRenameWorkspace(ws, name));
                        }
                      }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="CloudDrawingsDialog__item-action CloudDrawingsDialog__item-action--danger"
                      disabled={busy}
                      onClick={() => deleteWorkspace(ws)}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
              {confirmDelete?.id === ws.id && (
                <div
                  className="CloudDrawingsDialog__confirm"
                  role="group"
                  aria-label={`Delete "${ws.name}"`}
                  data-testid="cloud-workspace-delete-choice"
                >
                  <div>
                    "{ws.name}" contains {plural(count, "drawing")}. What should
                    happen to {count === 1 ? "it" : "them"}?
                  </div>
                  <div className="CloudDrawingsDialog__actions">
                    <FilledButton
                      size="medium"
                      variant="outlined"
                      label="Move drawings to Personal"
                      onClick={() =>
                        !busy &&
                        run(async () => {
                          onConfirmDeleteChange(null);
                          try {
                            await onDeleteWorkspace(ws, "unassign");
                          } finally {
                            await onRefresh();
                          }
                        })
                      }
                    />
                    <FilledButton
                      size="medium"
                      variant="outlined"
                      color="danger"
                      label="Delete the drawings too"
                      onClick={() => {
                        if (busy) {
                          return;
                        }
                        if (
                          window.confirm(
                            `Permanently delete "${ws.name}" and its ${plural(
                              count,
                              "drawing",
                            )}? This can't be undone here.`,
                          )
                        ) {
                          run(async () => {
                            onConfirmDeleteChange(null);
                            try {
                              await onDeleteWorkspace(ws, "delete");
                            } finally {
                              await onRefresh();
                            }
                          });
                        }
                      }}
                    />
                    <FilledButton
                      size="medium"
                      variant="outlined"
                      color="muted"
                      label="Cancel"
                      onClick={() => onConfirmDeleteChange(null)}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
};
