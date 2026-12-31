import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";

export const FileDropActionDialog = ({
  fileName,
  isLinked,
  linkedName,
  onReplace,
  onAppend,
  onCancel,
}: {
  fileName: string;
  isLinked: boolean;
  linkedName: string | null;
  onReplace: () => void;
  onAppend: () => void;
  onCancel: () => void;
}) => (
  <Dialog
    className="CloudFileDropDialog"
    size="small"
    title="Open Excalidraw file"
    onCloseRequest={onCancel}
  >
    <p className="CloudFileDropDialog__message">
      How would you like to open <strong>{fileName}</strong>?
    </p>
    <p className="CloudFileDropDialog__note">
      {isLinked && linkedName
        ? `Append adds its elements to "${linkedName}" (and autosaves). Replace saves pending edits first and stops saving to "${linkedName}".`
        : "Append keeps your current canvas and adds the new elements beside it. Replace discards the current unsaved canvas."}
    </p>
    <div className="CloudFileDropDialog__actions">
      <FilledButton size="large" label="Append to canvas" onClick={onAppend} />
      <FilledButton
        size="large"
        variant="outlined"
        label="Replace canvas"
        onClick={onReplace}
      />
      <FilledButton
        size="large"
        variant="outlined"
        color="muted"
        label="Cancel"
        onClick={onCancel}
      />
    </div>
  </Dialog>
);
