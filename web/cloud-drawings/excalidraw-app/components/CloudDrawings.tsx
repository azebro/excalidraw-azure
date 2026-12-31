// "My drawings": public entry point and orchestrator for the per-user cloud
// library. Keeping these exports here leaves app-integration.patch untouched.

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { useAtom } from "../app-jotai";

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
import { useCloudAutosave } from "./cloud-drawings/useCloudAutosave";

import "./CloudDrawings.scss";

export {
  cloudDrawingsDialogOpenAtom,
  cloudIcon,
  CloudDrawingsMenuItem,
  CloudDrawingsTrigger,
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

  if (!isOpen) {
    return null;
  }

  return (
    <CloudDrawingsDialog
      onClose={() => setOpen(false)}
      active={cloud.active}
      saveState={cloud.saveState}
      workspaces={cloud.workspaces}
      currentUser={cloud.currentUser}
      signingOut={cloud.signingOut}
      defaultName={excalidrawAPI.getName() || DEFAULT_NAME}
      onOpen={cloud.openDrawing}
      onSaveAsNew={cloud.saveAsNew}
      onStartBlank={cloud.startBlank}
      onNewDrawingIn={cloud.newDrawingIn}
      onRename={cloud.rename}
      onDelete={cloud.remove}
      onMove={cloud.moveDrawings}
      onLoadDrawings={cloud.loadDrawings}
      onRefreshWorkspaces={cloud.refreshWorkspaces}
      onRefreshUser={cloud.refreshCurrentUser}
      onCreateWorkspace={cloud.addWorkspace}
      onRenameWorkspace={cloud.editWorkspace}
      onDeleteWorkspace={cloud.removeWorkspace}
      onDetach={cloud.detach}
      onRetry={cloud.retry}
      onResolveConflict={cloud.resolveConflict}
      onSignOut={cloud.signOut}
    />
  );
};
