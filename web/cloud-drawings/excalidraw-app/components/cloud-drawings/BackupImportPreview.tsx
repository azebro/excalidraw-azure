import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";

import { plural } from "./cloudDrawingsHelpers";

import type { ImportPlan } from "../../data/zipBackup";

export const BackupImportPreview = ({
  plan,
  busy,
  progressText,
  onConfirm,
  onCancel,
}: {
  plan: ImportPlan;
  busy: boolean;
  progressText: string;
  onConfirm: () => void;
  onCancel: () => void;
}) => (
  <div
    className="CloudDrawingsDialog__import-preview"
    data-testid="cloud-drawings-import-preview"
  >
    <div className="CloudDrawingsDialog__import-title">Import preview</div>
    <ul className="CloudDrawingsDialog__import-summary">
      <li>
        <strong>{plural(plan.drawings.length, "drawing")}</strong> ready to
        import
      </li>
      {plan.workspacesToCreate.length > 0 && (
        <li>
          <strong>{plural(plan.workspacesToCreate.length, "workspace")}</strong>{" "}
          to create: {plan.workspacesToCreate.join(", ")}
        </li>
      )}
      {plan.collisions > 0 && (
        <li>
          <strong>{plural(plan.collisions, "name collision")}</strong> — will be
          imported as copies (existing drawings will not be overwritten)
        </li>
      )}
      {plan.skipped.length > 0 && (
        <li>
          <strong>
            {plan.skipped.length}{" "}
            {plan.skipped.length === 1 ? "entry" : "entries"}
          </strong>{" "}
          skipped
        </li>
      )}
    </ul>

    {plan.warnings.length > 0 && (
      <div className="CloudDrawingsDialog__import-warnings" role="status">
        {plan.warnings.map((warning, idx) => (
          <div key={idx}>{warning}</div>
        ))}
      </div>
    )}

    {plan.skipped.length > 0 && (
      <details className="CloudDrawingsDialog__import-skipped">
        <summary>Show skipped entries ({plan.skipped.length})</summary>
        <ul>
          {plan.skipped.slice(0, 20).map((entry, idx) => (
            <li key={idx}>
              <code>{entry.path}</code> — {entry.reason}
            </li>
          ))}
          {plan.skipped.length > 20 && (
            <li>…and {plan.skipped.length - 20} more</li>
          )}
        </ul>
      </details>
    )}

    {progressText && (
      <div className="CloudDrawingsDialog__import-progress" role="status">
        {progressText}
      </div>
    )}

    <div className="CloudDrawingsDialog__actions">
      <FilledButton
        size="medium"
        disabled={busy || plan.drawings.length === 0}
        label={
          plan.drawings.length > 0
            ? `Import ${plural(plan.drawings.length, "drawing")}`
            : "Nothing to import"
        }
        onClick={() => !busy && plan.drawings.length > 0 && onConfirm()}
      />
      <FilledButton
        size="medium"
        variant="outlined"
        color="muted"
        disabled={busy}
        label="Cancel"
        onClick={() => !busy && onCancel()}
      />
    </div>
  </div>
);
