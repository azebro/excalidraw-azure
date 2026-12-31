import { hashElementsVersion } from "@excalidraw/element";

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

import { PERSONAL, PERSONAL_VALUE } from "./cloudDrawingsAtoms";

import type { SaveState } from "./cloudDrawingsAtoms";
import type {
  ActiveCloudDrawing,
  CloudDrawingInfo,
  Workspace,
} from "../../data/cloudDrawings";

export type DrawingGroup = {
  key: string; // PERSONAL_VALUE or the workspace ID
  workspace: Workspace | null;
  name: string;
  drawings: CloudDrawingInfo[];
};

/**
 * Where a drawing lives: a workspace name, "Personal", or null while the
 * workspaces haven't loaded yet.
 */
export const locationName = (
  workspaceId: string | null | undefined,
  workspaces: Workspace[] | null,
) => {
  if (!workspaceId) {
    return PERSONAL;
  }
  if (!workspaces) {
    return null;
  }
  return workspaces.find((ws) => ws.id === workspaceId)?.name ?? PERSONAL;
};

export const toWorkspaceId = (value: string) =>
  value === PERSONAL_VALUE ? null : value;

export const sceneSignature = (
  elements: readonly ExcalidrawElement[],
  appState: Pick<AppState, "viewBackgroundColor">,
  files: BinaryFiles,
) =>
  `${hashElementsVersion(elements)}:${Object.keys(files).length}:${
    appState.viewBackgroundColor
  }`;

export const hasVisibleElements = (elements: readonly ExcalidrawElement[]) =>
  elements.some((element) => !element.isDeleted);

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export const statusLabel = (
  state: SaveState,
  active: ActiveCloudDrawing | null,
) => {
  if (!active) {
    return "";
  }
  switch (state.kind) {
    case "pending":
    case "saving":
      return "Saving…";
    case "conflict":
      return "Conflict";
    case "error":
      return "Not saved";
    case "empty":
      return "Empty - not saved";
    default:
      return "Saved";
  }
};

export const formatWhen = (iso: string) => {
  const then = new Date(iso).getTime();
  const seconds = Math.round((then - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const abs = Math.abs(seconds);
  if (abs < 60) {
    return rtf.format(seconds, "second");
  }
  if (abs < 3600) {
    return rtf.format(Math.round(seconds / 60), "minute");
  }
  if (abs < 86400) {
    return rtf.format(Math.round(seconds / 3600), "hour");
  }
  if (abs < 86400 * 7) {
    return rtf.format(Math.round(seconds / 86400), "day");
  }
  return new Date(iso).toLocaleDateString();
};

export const formatSize = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export const plural = (n: number, word: string) =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

export type SortOrder = "updated" | "name";

/**
 * Groups drawings (Personal first, then workspaces with drawings), applying
 * optional case-insensitive search (matching drawing name or workspace name)
 * and sorting (`updated` newest-first or `name` A–Z with deterministic ID
 * tiebreak). While searching, empty groups (including Personal) are omitted.
 */
export const groupDrawings = (
  drawings: CloudDrawingInfo[],
  workspaces: Workspace[],
  opts: { query?: string; sort?: SortOrder } = {},
): DrawingGroup[] => {
  const query = (opts.query ?? "").normalize("NFC").trim().toLowerCase();
  const sort: SortOrder = opts.sort ?? "updated";
  const known = new Set(workspaces.map((ws) => ws.id));

  const sortDrawings = (list: CloudDrawingInfo[]) =>
    sort === "name"
      ? [...list].sort(
          (a, b) =>
            a.name.localeCompare(b.name, undefined, {
              sensitivity: "base",
              numeric: true,
            }) || a.id.localeCompare(b.id),
        )
      : [...list].sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
        );

  const filterForGroup = (groupName: string, list: CloudDrawingInfo[]) => {
    if (!query) {
      return sortDrawings(list);
    }
    const wsMatch = groupName.normalize("NFC").toLowerCase().includes(query);
    return sortDrawings(
      wsMatch
        ? list
        : list.filter((d) =>
            d.name.normalize("NFC").toLowerCase().includes(query),
          ),
    );
  };

  const personal: DrawingGroup = {
    key: PERSONAL_VALUE,
    workspace: null,
    name: PERSONAL,
    drawings: filterForGroup(
      PERSONAL,
      drawings.filter((d) => !d.workspaceId || !known.has(d.workspaceId)),
    ),
  };
  const latest = (group: DrawingGroup) =>
    group.drawings.reduce(
      (max, d) => (d.updatedAt > max ? d.updatedAt : max),
      "",
    );
  const groups = workspaces
    .map((ws) => ({
      key: ws.id,
      workspace: ws,
      name: ws.name,
      drawings: filterForGroup(
        ws.name,
        drawings.filter((d) => d.workspaceId === ws.id),
      ),
    }))
    .filter((group) => group.drawings.length > 0)
    .sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name, undefined, {
            sensitivity: "base",
            numeric: true,
          }) || a.workspace.createdAt.localeCompare(b.workspace.createdAt)
        : latest(b).localeCompare(latest(a)) ||
          a.workspace.createdAt.localeCompare(b.workspace.createdAt) ||
          a.name.localeCompare(b.name),
    );
  if (query && personal.drawings.length === 0) {
    return groups;
  }
  return [personal, ...groups];
};
