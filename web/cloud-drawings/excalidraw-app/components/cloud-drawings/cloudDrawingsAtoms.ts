import { atom } from "../../app-jotai";
import { loadActiveCloudDrawing } from "../../data/cloudDrawings";

import type {
  ActiveCloudDrawing,
  CloudUser,
  Workspace,
} from "../../data/cloudDrawings";

export const AUTOSAVE_DEBOUNCE_MS = 2000;
export const AUTOSAVE_MAX_WAIT_MS = 10000;
export const RETRY_MS = 15000;
export const DEFAULT_NAME = "Untitled drawing";
export const PERSONAL = "Personal";
// <select> value for the virtual Personal group (workspace IDs are 12
// characters long, so they can't collide with it).
export const PERSONAL_VALUE = "personal";

export type SaveState =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "saving" }
  | { kind: "saved"; at: number }
  | { kind: "empty" }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string };

export const cloudDrawingsDialogOpenAtom = atom(false);
export const activeCloudDrawingAtom = atom<ActiveCloudDrawing | null>(
  loadActiveCloudDrawing(),
);
export const saveStateAtom = atom<SaveState>({ kind: "idle" });
// null until loaded (or when the API isn't reachable).
export const workspacesAtom = atom<Workspace[] | null>(null);
// null until loaded (or when /api/v2/me is temporarily unavailable).
export const currentUserAtom = atom<CloudUser | null>(null);
export const signingOutAtom = atom(false);
// Wrapped in an object so Jotai does not interpret the function as an updater.
export const signOutActionAtom = atom<{ run: () => Promise<void> } | null>(
  null,
);
