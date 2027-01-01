import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

import { thumbnailPlaceholderIcon } from "./cloudDrawingsIcons";

import type { BlobHandle, ThumbnailCache } from "./thumbnailCache";

type RootObserverEntry = {
  observer: IntersectionObserver;
  targets: Map<Element, (isIntersecting: boolean) => void>;
};

const observerPool = new WeakMap<HTMLElement, RootObserverEntry>();

const observeElement = (
  root: HTMLElement,
  target: Element,
  callback: (isIntersecting: boolean) => void,
): (() => void) => {
  let entry = observerPool.get(root);
  if (!entry) {
    const targets = new Map<Element, (isIntersecting: boolean) => void>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          const cb = targets.get(record.target);
          cb?.(record.isIntersecting);
        }
      },
      { root, rootMargin: "120px 0px", threshold: 0 },
    );
    entry = { observer, targets };
    observerPool.set(root, entry);
  }
  entry.targets.set(target, callback);
  entry.observer.observe(target);

  return () => {
    const current = observerPool.get(root);
    if (!current) {
      return;
    }
    current.observer.unobserve(target);
    current.targets.delete(target);
    if (current.targets.size === 0) {
      current.observer.disconnect();
      observerPool.delete(root);
    }
  };
};

type RenderState = "idle" | "loading" | "ready" | "missing" | "error";

export const DrawingThumbnail = ({
  drawingId,
  drawingEtag,
  cache,
  scrollRoot,
  variant,
}: {
  drawingId: string;
  drawingEtag: string;
  cache: ThumbnailCache;
  scrollRoot: HTMLElement | null;
  variant: "list" | "grid";
}) => {
  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const heldHandleRef = useRef<BlobHandle | null>(null);
  const [isVisible, setIsVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [version, setVersion] = useState(0);
  const [renderState, setRenderState] = useState<{
    state: RenderState;
    url: string | null;
  }>({ state: "idle", url: null });

  const setHeldHandle = (next: BlobHandle | null): boolean => {
    const prev = heldHandleRef.current;
    if (prev === next) {
      return next === null || !next.revoked;
    }
    if (next && !cache.retainHandle(next)) {
      return false;
    }
    heldHandleRef.current = next;
    if (prev) {
      cache.releaseHandle(prev);
    }
    return true;
  };

  // Release any held BlobHandle on unmount.
  useEffect(() => {
    return () => {
      const prev = heldHandleRef.current;
      heldHandleRef.current = null;
      if (prev) {
        cache.releaseHandle(prev);
      }
    };
  }, [cache]);

  // Subscribe to live seed/invalidate/clear notifications for this drawing.
  useEffect(() => {
    return cache.subscribe(drawingId, () => {
      setVersion((v) => v + 1);
    });
  }, [cache, drawingId]);

  // Observe intersection strictly relative to the dialog scroll container.
  // Never fall back to root: null during tab-switch remount frames.
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      setIsVisible(true);
      return;
    }
    const target = wrapperRef.current;
    if (!target || !scrollRoot) {
      setIsVisible(false);
      return;
    }
    return observeElement(scrollRoot, target, (intersecting) => {
      setIsVisible(intersecting);
    });
  }, [scrollRoot]);

  // Load or serve from cache whenever visible, or immediately on cache hit.
  useEffect(() => {
    const hit = cache.peek(drawingId, drawingEtag);
    if (hit) {
      if (hit.status === "ready") {
        if (setHeldHandle(hit.handle)) {
          setRenderState({ state: "ready", url: hit.handle.url });
        } else {
          setHeldHandle(null);
          setRenderState({ state: "idle", url: null });
        }
      } else {
        setHeldHandle(null);
        setRenderState({ state: "missing", url: null });
      }
      return;
    }

    if (!isVisible) {
      setHeldHandle(null);
      setRenderState({ state: "idle", url: null });
      return;
    }

    let active = true;
    setRenderState((prev) =>
      prev.state === "ready" ? prev : { state: "loading", url: null },
    );
    const { promise, cancel } = cache.load(drawingId, drawingEtag);
    void promise.then((result) => {
      if (!active || result.status === "aborted") {
        return;
      }
      if (result.status === "ready") {
        if (setHeldHandle(result.handle)) {
          setRenderState({ state: "ready", url: result.handle.url });
        }
      } else if (result.status === "missing") {
        setHeldHandle(null);
        setRenderState({ state: "missing", url: null });
      } else if (!heldHandleRef.current || heldHandleRef.current.revoked) {
        setHeldHandle(null);
        setRenderState({ state: "error", url: null });
      }
    });

    return () => {
      active = false;
      cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache, drawingId, drawingEtag, isVisible, version]);

  return (
    <span
      ref={wrapperRef}
      className={clsx(
        "CloudDrawingsDialog__thumb",
        `CloudDrawingsDialog__thumb--${variant}`,
      )}
      data-testid="cloud-drawing-thumbnail"
      data-thumbnail-state={renderState.state}
    >
      {renderState.state === "ready" && renderState.url ? (
        <img
          src={renderState.url}
          alt=""
          className="CloudDrawingsDialog__thumb-img"
          data-testid="cloud-drawing-thumbnail-img"
          decoding="async"
          draggable={false}
        />
      ) : (
        <span
          className="CloudDrawingsDialog__thumb-placeholder"
          data-testid="cloud-drawing-thumbnail-placeholder"
          aria-hidden="true"
        >
          {thumbnailPlaceholderIcon}
        </span>
      )}
    </span>
  );
};
