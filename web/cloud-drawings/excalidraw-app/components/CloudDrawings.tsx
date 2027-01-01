// "My drawings": public entry point and orchestrator for the per-user cloud
// library. Keeping these exports here leaves app-integration.patch untouched.

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { useAtom } from "../app-jotai";
import { createCloudDrawing } from "../data/cloudDrawings";

import {
  cloudDrawingsDialogOpenAtom,
  DEFAULT_NAME,
} from "./cloud-drawings/cloudDrawingsAtoms";
import { CloudDrawingsDialog } from "./cloud-drawings/CloudDrawingsDialog";
import { cloudIcon } from "./cloud-drawings/cloudDrawingsIcons";
import {
  CloudDrawingsMenuItem,
  CloudDrawingsTrigger,
} from "./cloud-drawings/CloudDrawingsTrigger";
import {
  CloudLibraryAdapter,
  useCloudLibrarySync,
} from "./cloud-drawings/cloudLibraryAdapter";
import { FileDropActionDialog } from "./cloud-drawings/FileDropActionDialog";
import { useCloudAutosave } from "./cloud-drawings/useCloudAutosave";

import "./CloudDrawings.scss";

export {
  cloudDrawingsDialogOpenAtom,
  cloudIcon,
  CloudDrawingsMenuItem,
  CloudDrawingsTrigger,
  CloudLibraryAdapter,
};

export const CloudDrawings = ({
  excalidrawAPI,
  isCollaborating,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI;
  isCollaborating: boolean;
}) => {
  const [isOpen, setOpen] = useAtom(cloudDrawingsDialogOpenAtom);
  const cloud = useCloudAutosave({ excalidrawAPI, isCollaborating });
  useCloudLibrarySync(excalidrawAPI);

  return (
    <>
      {isOpen && (
        <CloudDrawingsDialog
          onClose={() => setOpen(false)}
          active={cloud.active}
          saveState={cloud.saveState}
          workspaces={cloud.workspaces}
          currentUser={cloud.currentUser}
          signingOut={cloud.signingOut}
          darkMode={excalidrawAPI.getAppState().theme === "dark"}
          defaultName={excalidrawAPI.getName() || DEFAULT_NAME}
          onOpen={cloud.openDrawing}
          onSaveAsNew={cloud.saveAsNew}
          onStartBlank={cloud.startBlank}
          onNewDrawingIn={cloud.newDrawingIn}
          onRename={cloud.rename}
          onDuplicate={cloud.duplicate}
          onRestoreVersion={cloud.restoreVersion}
          onOpenVersionAsCopy={cloud.openVersionAsCopy}
          onFlushActiveIfPending={cloud.flushActiveIfPending}
          onDelete={cloud.remove}
          onMove={cloud.moveDrawings}
          onLoadDrawings={cloud.loadDrawings}
          onRefreshWorkspaces={cloud.refreshWorkspaces}
          onRefreshUser={cloud.refreshCurrentUser}
          onCreateWorkspace={cloud.addWorkspace}
          onCreateDrawingRaw={createCloudDrawing}
          onRenameWorkspace={cloud.editWorkspace}
          onDeleteWorkspace={cloud.removeWorkspace}
          onDetach={cloud.detach}
          onRetry={cloud.retry}
          onResolveConflict={cloud.resolveConflict}
          onSignOut={cloud.signOut}
          thumbnailCache={cloud.thumbnailCache}
          onInvalidateThumbnail={cloud.invalidateThumbnail}
        />
      )}
      {cloud.pendingFileDrop && (
        <FileDropActionDialog
          fileName={cloud.pendingFileDrop.fileName}
          isLinked={cloud.pendingFileDrop.isLinked}
          linkedName={cloud.pendingFileDrop.linkedName}
          onReplace={() => void cloud.handleFileDropReplace()}
          onAppend={() => void cloud.handleFileDropAppend()}
          onCancel={cloud.handleFileDropCancel}
        />
      )}
    </>
  );
};
