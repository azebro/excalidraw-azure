import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import clsx from "clsx";

import { locationName, statusLabel } from "./cloudDrawingsHelpers";
import { cloudIcon } from "./cloudDrawingsIcons";

import type { SaveState } from "./cloudDrawingsAtoms";
import type { ActiveCloudDrawing, Workspace } from "../../data/cloudDrawings";

export const ActiveDrawingBanner = ({
  active,
  saveState,
  workspaces,
  busy,
  onResolveConflict,
  onRetry,
  onDetach,
  onRefresh,
  onClose,
  run,
}: {
  active: ActiveCloudDrawing;
  saveState: SaveState;
  workspaces: Workspace[] | null;
  busy: boolean;
  onResolveConflict: (
    choice: "overwrite" | "reload" | "copy",
    copyName: string,
  ) => Promise<void>;
  onRetry: () => Promise<void>;
  onDetach: () => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
  run: (action: () => Promise<unknown> | unknown) => Promise<unknown>;
}) => {
  const status = statusLabel(saveState, active);
  const activeLocation = locationName(active.workspaceId, workspaces);

  return (
    <div
      className={clsx("CloudDrawingsDialog__current", {
        "CloudDrawingsDialog__current--problem":
          saveState.kind === "error" || saveState.kind === "conflict",
      })}
      data-testid="cloud-drawings-current"
    >
      <div className="CloudDrawingsDialog__current-text">
        <span className="CloudDrawingsDialog__icon">{cloudIcon}</span>
        <span>
          Saving to{" "}
          <strong>
            {activeLocation ? `${activeLocation} / ` : ""}
            {active.name}
          </strong>
          {" · "}
          <span className="CloudDrawingsDialog__status">{status}</span>
        </span>
      </div>
      {"message" in saveState && (
        <div className="CloudDrawingsDialog__message">{saveState.message}</div>
      )}
      <div className="CloudDrawingsDialog__actions">
        {saveState.kind === "conflict" ? (
          <>
            <FilledButton
              size="medium"
              variant="outlined"
              label="Keep my version"
              onClick={() =>
                !busy &&
                run(async () => {
                  await onResolveConflict("overwrite", "");
                  await onRefresh();
                })
              }
            />
            <FilledButton
              size="medium"
              variant="outlined"
              label="Load saved version"
              onClick={() =>
                !busy &&
                run(async () => {
                  await onResolveConflict("reload", "");
                  onClose();
                })
              }
            />
            <FilledButton
              size="medium"
              variant="outlined"
              label="Save mine as a copy"
              onClick={() =>
                !busy &&
                run(async () => {
                  await onResolveConflict("copy", `${active.name} (copy)`);
                  await onRefresh();
                })
              }
            />
          </>
        ) : (
          <>
            {saveState.kind === "error" && (
              <FilledButton
                size="medium"
                variant="outlined"
                label="Retry now"
                onClick={() =>
                  !busy &&
                  run(async () => {
                    await onRetry();
                    await onRefresh();
                  })
                }
              />
            )}
            <FilledButton
              size="medium"
              variant="outlined"
              color="muted"
              label="Stop saving to this drawing"
              onClick={() => !busy && onDetach()}
            />
          </>
        )}
      </div>
    </div>
  );
};
