import {
  exportToCanvas,
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw";
import { useEffect, useRef, useState } from "react";

import type { BinaryFiles } from "@excalidraw/excalidraw/types";

import { hasVisibleElements } from "./cloudDrawingsHelpers";

type PreviewStatus = "loading" | "ready" | "empty" | "error";

/**
 * Strictly read-only snapshot preview using Excalidraw's `exportToCanvas`.
 * Never mounts a live editor, touches localStorage, or wires autosave.
 */
export const VersionPreviewCanvas = ({
  sceneText,
  loading,
  error,
  darkMode,
  label,
}: {
  sceneText: string | null;
  loading: boolean;
  error: string;
  darkMode: boolean;
  label: string;
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<PreviewStatus>("loading");
  const [renderError, setRenderError] = useState("");

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const clearCanvas = () => {
      const canvases = container.querySelectorAll("canvas");
      canvases.forEach((canvas) => {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      });
    };

    clearCanvas();
    setRenderError("");

    if (loading) {
      setStatus("loading");
      return;
    }
    if (error || !sceneText) {
      setStatus("error");
      return;
    }

    let cancelled = false;
    setStatus("loading");

    void (async () => {
      try {
        const parsed = JSON.parse(sceneText);
        if (
          !parsed ||
          typeof parsed !== "object" ||
          !Array.isArray(parsed.elements)
        ) {
          throw new Error("Snapshot is not a valid Excalidraw scene.");
        }
        const restoredElements = restoreElements(parsed.elements, null, {
          deleteInvisibleElements: true,
        });
        if (!hasVisibleElements(restoredElements)) {
          if (!cancelled) {
            setStatus("empty");
          }
          return;
        }
        const restoredAppState = restoreAppState(
          parsed.appState && typeof parsed.appState === "object"
            ? parsed.appState
            : null,
          null,
        );
        const files: BinaryFiles =
          parsed.files && typeof parsed.files === "object" ? parsed.files : {};

        const canvas = await exportToCanvas({
          elements: restoredElements,
          appState: {
            ...restoredAppState,
            exportBackground: true,
            exportWithDarkMode: darkMode,
          },
          files,
          maxWidthOrHeight: 960,
          exportPadding: 24,
        });
        if (cancelled) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        canvas.setAttribute("data-testid", "version-preview-canvas");
        canvas.setAttribute("aria-label", label);
        canvas.setAttribute("role", "img");
        container.replaceChildren(canvas);
        setStatus("ready");
      } catch (err) {
        if (!cancelled) {
          setRenderError(
            err instanceof Error
              ? err.message
              : "Could not render snapshot preview.",
          );
          setStatus("error");
        }
      }
    })();

    return () => {
      cancelled = true;
      clearCanvas();
    };
  }, [sceneText, loading, error, darkMode, label]);

  const message = loading
    ? "Loading snapshot preview…"
    : error || renderError
    ? error || renderError
    : status === "empty"
    ? "This version is an empty canvas."
    : status === "loading"
    ? "Rendering preview…"
    : "";

  return (
    <div
      className="CloudDrawingsDialog__preview-frame"
      data-testid="version-preview-frame"
      aria-busy={loading || status === "loading"}
    >
      <div
        ref={containerRef}
        className="CloudDrawingsDialog__preview-canvas-wrap"
        hidden={status !== "ready"}
      />
      {message && (
        <div
          className="CloudDrawingsDialog__preview-placeholder"
          role={error || renderError ? "alert" : "status"}
        >
          {message}
        </div>
      )}
    </div>
  );
};
