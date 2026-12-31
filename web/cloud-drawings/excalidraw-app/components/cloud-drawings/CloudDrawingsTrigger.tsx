import { MainMenu } from "@excalidraw/excalidraw/index";
import clsx from "clsx";

import { useAtomValue, useSetAtom } from "../../app-jotai";

import {
  activeCloudDrawingAtom,
  cloudDrawingsDialogOpenAtom,
  currentUserAtom,
  saveStateAtom,
  signingOutAtom,
  signOutActionAtom,
  workspacesAtom,
} from "./cloudDrawingsAtoms";
import { locationName, statusLabel } from "./cloudDrawingsHelpers";
import { cloudIcon, signOutIcon } from "./cloudDrawingsIcons";

export const CloudDrawingsTrigger = () => {
  const setOpen = useSetAtom(cloudDrawingsDialogOpenAtom);
  const active = useAtomValue(activeCloudDrawingAtom);
  const workspaces = useAtomValue(workspacesAtom);
  const state = useAtomValue(saveStateAtom);
  const isProblem = state.kind === "error" || state.kind === "conflict";
  const status = statusLabel(state, active);
  const location = active ? locationName(active.workspaceId, workspaces) : null;
  const fullName = active
    ? location
      ? `${location} / ${active.name}`
      : active.name
    : "";
  return (
    <button
      type="button"
      className={clsx("CloudDrawingsTrigger", {
        "CloudDrawingsTrigger--problem": isProblem,
        "CloudDrawingsTrigger--busy":
          state.kind === "saving" || state.kind === "pending",
      })}
      onClick={() => setOpen(true)}
      title={
        active
          ? `Autosaving to "${fullName}" in My drawings${
              "message" in state ? ` - ${state.message}` : ""
            }`
          : "Open or save drawings in your cloud library"
      }
      data-testid="cloud-drawings-trigger"
    >
      <span className="CloudDrawingsTrigger__icon">{cloudIcon}</span>
      {active ? (
        <>
          <span className="CloudDrawingsTrigger__name">
            {location && (
              <span
                className="CloudDrawingsTrigger__location"
                data-testid="cloud-drawings-location"
              >
                {location} /{" "}
              </span>
            )}
            {active.name}
          </span>
          <span className="CloudDrawingsTrigger__status">{status}</span>
        </>
      ) : (
        <span className="CloudDrawingsTrigger__name">My drawings</span>
      )}
    </button>
  );
};

export const CloudDrawingsMenuItem = () => {
  const setOpen = useSetAtom(cloudDrawingsDialogOpenAtom);
  const active = useAtomValue(activeCloudDrawingAtom);
  const state = useAtomValue(saveStateAtom);
  const currentUser = useAtomValue(currentUserAtom);
  const signingOut = useAtomValue(signingOutAtom);
  const signOutAction = useAtomValue(signOutActionAtom);
  const isProblem = state.kind === "error" || state.kind === "conflict";
  const status = statusLabel(state, active);

  const signOutDisabled = signingOut || !signOutAction;

  const handleSignOut = () => {
    if (signOutDisabled) {
      return;
    }
    void signOutAction.run();
  };

  return (
    <>
      <MainMenu.Item
        icon={cloudIcon}
        onSelect={() => setOpen(true)}
        data-testid="cloud-drawings-menu-item"
      >
        <span className="CloudDrawingsMenuItem__content">
          <span className="CloudDrawingsMenuItem__label">My drawings</span>
          {status && (
            <span
              className={clsx("CloudDrawingsMenuItem__status", {
                "CloudDrawingsMenuItem__status--problem": isProblem,
              })}
              data-testid="cloud-drawings-menu-status"
            >
              {status}
            </span>
          )}
        </span>
      </MainMenu.Item>
      <MainMenu.Item
        icon={signOutIcon}
        className={clsx("CloudDrawingsMenuItem__signout-item", {
          "CloudDrawingsMenuItem__signout-item--busy": signOutDisabled,
        })}
        onSelect={handleSignOut}
        aria-disabled={signOutDisabled || undefined}
        title={
          currentUser?.name ? `Signed in as ${currentUser.name}` : "Sign out"
        }
        data-testid="cloud-drawings-menu-signout"
      >
        <span className="CloudDrawingsMenuItem__signout">
          <span className="CloudDrawingsMenuItem__signout-label">
            {signingOut ? "Signing out…" : "Sign out"}
          </span>
          {currentUser?.name && (
            <span
              className="CloudDrawingsMenuItem__user"
              data-testid="cloud-drawings-menu-user"
            >
              {currentUser.name}
            </span>
          )}
        </span>
      </MainMenu.Item>
      <MainMenu.Separator />
    </>
  );
};
