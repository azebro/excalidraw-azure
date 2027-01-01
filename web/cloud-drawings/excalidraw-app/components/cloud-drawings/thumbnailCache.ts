import { CloudDrawingsError, normalizeEtag } from "../../data/cloudDrawings";

import type {
  DrawingThumbnailInfo,
  ThumbnailFetchResult,
} from "../../data/cloudDrawings";

export type BlobHandle = {
  readonly url: string;
  refs: number;
  revoked: boolean;
};

export type ThumbnailLookupResult =
  | { status: "ready"; handle: BlobHandle }
  | { status: "missing" }
  | { status: "error"; signedOut: boolean }
  | { status: "aborted" };

export type ThumbnailPeekResult =
  | { status: "ready"; handle: BlobHandle }
  | { status: "missing" };

type ReadyEntry = {
  key: string;
  drawingId: string;
  drawingEtag: string;
  status: "ready";
  handle: BlobHandle;
  thumbEtag: string | null;
};

type MissingEntry = {
  key: string;
  drawingId: string;
  drawingEtag: string;
  status: "missing";
  expiresAt: number;
};

type CacheEntry = ReadyEntry | MissingEntry;

type InFlightEntry = {
  key: string;
  drawingId: string;
  drawingEtag: string;
  generation: number;
  waiters: number;
  started: boolean;
  cancelled: boolean;
  controller: AbortController;
  promise: Promise<ThumbnailLookupResult>;
  resolve: (result: ThumbnailLookupResult) => void;
};

export type ThumbnailCacheOptions = {
  fetcher: (
    drawingId: string,
    opts?: { ifNoneMatch?: string; signal?: AbortSignal },
  ) => Promise<ThumbnailFetchResult>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  maxEntries?: number;
  maxConcurrent?: number;
  missingTtlMs?: number;
  now?: () => number;
};

const makeCacheKey = (drawingId: string, drawingEtag: string): string =>
  `${drawingId}\0${normalizeEtag(drawingEtag)}`;

const isAbortErr = (err: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) ||
  (err instanceof Error && err.name === "AbortError");

/**
 * Bounded LRU thumbnail cache keyed by `(drawingId, drawingEtag)`.
 *
 * Uses shared ref-counted `BlobHandle`s so cache entries, mounted UI
 * components, and in-flight conditional `304` revalidations can safely share
 * an object URL without premature revocation or double-revocation.
 */
export class ThumbnailCache {
  private readonly fetcher: ThumbnailCacheOptions["fetcher"];
  private readonly createObjectURL: (blob: Blob) => string;
  private readonly revokeObjectURL: (url: string) => void;
  private readonly maxEntries: number;
  private readonly maxConcurrent: number;
  private readonly missingTtlMs: number;
  private readonly now: () => number;

  private readonly entries = new Map<string, CacheEntry>();
  private readonly latestReadyByDrawingId = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly queue: InFlightEntry[] = [];
  private activeCount = 0;

  constructor(options: ThumbnailCacheOptions) {
    this.fetcher = options.fetcher;
    this.createObjectURL =
      options.createObjectURL ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectURL =
      options.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url));
    this.maxEntries = options.maxEntries ?? 100;
    this.maxConcurrent = options.maxConcurrent ?? 6;
    this.missingTtlMs = options.missingTtlMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  retainHandle(handle: BlobHandle): boolean {
    if (handle.revoked) {
      return false;
    }
    handle.refs += 1;
    return true;
  }

  releaseHandle(handle: BlobHandle): void {
    handle.refs -= 1;
    if (handle.refs <= 0 && !handle.revoked) {
      handle.revoked = true;
      handle.refs = 0;
      this.revokeObjectURL(handle.url);
    }
  }

  private bumpGeneration(drawingId: string): number {
    const next = (this.generations.get(drawingId) ?? 0) + 1;
    this.generations.set(drawingId, next);
    return next;
  }

  private getGeneration(drawingId: string): number {
    return this.generations.get(drawingId) ?? 0;
  }

  private notify(drawingId: string): void {
    const set = this.listeners.get(drawingId);
    if (!set) {
      return;
    }
    for (const listener of [...set]) {
      listener();
    }
  }

  private notifyAll(): void {
    for (const drawingId of [...this.listeners.keys()]) {
      this.notify(drawingId);
    }
  }

  subscribe(drawingId: string, listener: () => void): () => void {
    let set = this.listeners.get(drawingId);
    if (!set) {
      set = new Set();
      this.listeners.set(drawingId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(drawingId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(drawingId);
      }
    };
  }

  private deleteEntry(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    this.entries.delete(key);
    if (
      entry.status === "ready" &&
      this.latestReadyByDrawingId.get(entry.drawingId) === key
    ) {
      this.latestReadyByDrawingId.delete(entry.drawingId);
    }
    if (entry.status === "ready") {
      this.releaseHandle(entry.handle);
    }
  }

  private removeOtherEntriesForDrawing(
    drawingId: string,
    keepKey?: string,
  ): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.drawingId === drawingId && key !== keepKey) {
        this.deleteEntry(key);
      }
    }
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.deleteEntry(oldestKey);
    }
  }

  private touchEntry(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  peek(drawingId: string, drawingEtag: string): ThumbnailPeekResult | null {
    const key = makeCacheKey(drawingId, drawingEtag);
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.status === "missing") {
      if (this.now() >= entry.expiresAt) {
        this.deleteEntry(key);
        return null;
      }
      this.touchEntry(key, entry);
      return { status: "missing" };
    }
    if (entry.handle.revoked) {
      this.deleteEntry(key);
      return null;
    }
    this.touchEntry(key, entry);
    return { status: "ready", handle: entry.handle };
  }

  load(
    drawingId: string,
    drawingEtag: string,
  ): { promise: Promise<ThumbnailLookupResult>; cancel: () => void } {
    const hit = this.peek(drawingId, drawingEtag);
    if (hit) {
      return {
        promise: Promise.resolve(hit),
        cancel: () => undefined,
      };
    }
    const key = makeCacheKey(drawingId, drawingEtag);
    let task = this.inFlight.get(key);
    if (!task || task.cancelled) {
      let resolveFn!: (result: ThumbnailLookupResult) => void;
      const promise = new Promise<ThumbnailLookupResult>((resolve) => {
        resolveFn = resolve;
      });
      task = {
        key,
        drawingId,
        drawingEtag,
        generation: this.getGeneration(drawingId),
        waiters: 0,
        started: false,
        cancelled: false,
        controller: new AbortController(),
        promise,
        resolve: resolveFn,
      };
      this.inFlight.set(key, task);
      this.queue.push(task);
      this.pumpQueue();
    }

    const activeTask = task;
    activeTask.waiters += 1;
    let released = false;
    return {
      promise: activeTask.promise,
      cancel: () => {
        if (released) {
          return;
        }
        released = true;
        activeTask.waiters -= 1;
        if (activeTask.waiters <= 0 && !activeTask.cancelled) {
          this.cancelTask(activeTask);
        }
      },
    };
  }

  private cancelTask(task: InFlightEntry): void {
    if (task.cancelled) {
      return;
    }
    task.cancelled = true;
    if (this.inFlight.get(task.key) === task) {
      this.inFlight.delete(task.key);
    }
    if (!task.started) {
      const idx = this.queue.indexOf(task);
      if (idx !== -1) {
        this.queue.splice(idx, 1);
      }
      task.resolve({ status: "aborted" });
      return;
    }
    task.controller.abort();
  }

  private cancelInFlightForDrawing(drawingId: string): void {
    for (const task of [...this.inFlight.values()]) {
      if (task.drawingId === drawingId) {
        this.cancelTask(task);
      }
    }
  }

  private pumpQueue(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.cancelled) {
        continue;
      }
      next.started = true;
      this.activeCount += 1;
      void this.runTask(next);
    }
  }

  private async runTask(task: InFlightEntry): Promise<void> {
    const prevKey = this.latestReadyByDrawingId.get(task.drawingId);
    const prevEntry = prevKey ? this.entries.get(prevKey) : undefined;
    let pinnedHandle: BlobHandle | null = null;
    let ifNoneMatch: string | undefined;

    if (
      prevEntry &&
      prevEntry.status === "ready" &&
      prevEntry.thumbEtag &&
      !prevEntry.handle.revoked
    ) {
      pinnedHandle = prevEntry.handle;
      this.retainHandle(pinnedHandle);
      ifNoneMatch = prevEntry.thumbEtag;
    }

    let result: ThumbnailLookupResult = { status: "aborted" };
    try {
      const res = await this.fetcher(task.drawingId, {
        ifNoneMatch,
        signal: task.controller.signal,
      });
      if (
        task.cancelled ||
        this.getGeneration(task.drawingId) !== task.generation
      ) {
        result = { status: "aborted" };
      } else if (res.status === 304) {
        if (pinnedHandle && !pinnedHandle.revoked) {
          this.retainHandle(pinnedHandle);
          const nextEntry: ReadyEntry = {
            key: task.key,
            drawingId: task.drawingId,
            drawingEtag: task.drawingEtag,
            status: "ready",
            handle: pinnedHandle,
            thumbEtag: res.etag || ifNoneMatch || null,
          };
          this.deleteEntry(task.key);
          this.entries.set(task.key, nextEntry);
          this.latestReadyByDrawingId.set(task.drawingId, task.key);
          this.removeOtherEntriesForDrawing(task.drawingId, task.key);
          this.evictIfNeeded();
          result = { status: "ready", handle: pinnedHandle };
        } else {
          // Fallback if pinned handle was somehow unavailable.
          result = { status: "error", signedOut: false };
        }
      } else if (res.status === 200) {
        const handle: BlobHandle = {
          url: this.createObjectURL(res.blob),
          refs: 1,
          revoked: false,
        };
        const nextEntry: ReadyEntry = {
          key: task.key,
          drawingId: task.drawingId,
          drawingEtag: task.drawingEtag,
          status: "ready",
          handle,
          thumbEtag: res.etag || null,
        };
        this.deleteEntry(task.key);
        this.entries.set(task.key, nextEntry);
        this.latestReadyByDrawingId.set(task.drawingId, task.key);
        this.removeOtherEntriesForDrawing(task.drawingId, task.key);
        this.evictIfNeeded();
        result = { status: "ready", handle };
      } else {
        // 404: cache as missing for missingTtlMs so cross-tab uploads recover.
        const missingEntry: MissingEntry = {
          key: task.key,
          drawingId: task.drawingId,
          drawingEtag: task.drawingEtag,
          status: "missing",
          expiresAt: this.now() + this.missingTtlMs,
        };
        this.deleteEntry(task.key);
        this.entries.set(task.key, missingEntry);
        this.removeOtherEntriesForDrawing(task.drawingId, task.key);
        this.evictIfNeeded();
        result = { status: "missing" };
      }
    } catch (err) {
      if (task.cancelled || isAbortErr(err, task.controller.signal)) {
        result = { status: "aborted" };
      } else {
        const signedOut = err instanceof CloudDrawingsError && err.isSignedOut;
        result = { status: "error", signedOut };
      }
    } finally {
      if (pinnedHandle) {
        this.releaseHandle(pinnedHandle);
      }
      if (this.inFlight.get(task.key) === task) {
        this.inFlight.delete(task.key);
      }
      this.activeCount -= 1;
      task.resolve(result);
      this.pumpQueue();
    }
  }

  /**
   * Immediately inserts a freshly uploaded thumbnail, aborting any in-flight
   * GET for the same drawing so a late 404 can never clobber it, and notifies
   * mounted subscribers.
   */
  seed(
    drawingId: string,
    drawingEtag: string,
    blob: Blob,
    thumbEtag: string | null,
  ): void {
    this.bumpGeneration(drawingId);
    this.cancelInFlightForDrawing(drawingId);
    const key = makeCacheKey(drawingId, drawingEtag);
    const handle: BlobHandle = {
      url: this.createObjectURL(blob),
      refs: 1,
      revoked: false,
    };
    const entry: ReadyEntry = {
      key,
      drawingId,
      drawingEtag,
      status: "ready",
      handle,
      thumbEtag: thumbEtag || null,
    };
    this.deleteEntry(key);
    this.entries.set(key, entry);
    this.latestReadyByDrawingId.set(drawingId, key);
    this.removeOtherEntriesForDrawing(drawingId, key);
    this.evictIfNeeded();
    this.notify(drawingId);
  }

  invalidate(drawingId: string): void {
    this.bumpGeneration(drawingId);
    this.cancelInFlightForDrawing(drawingId);
    this.removeOtherEntriesForDrawing(drawingId);
    this.notify(drawingId);
  }

  /**
   * Aborts all in-flight and queued requests and clears all cached entries.
   * Leaves the instance fully reusable (safe under React 18 StrictMode).
   */
  clear(): void {
    const activeDrawingIds = new Set<string>([
      ...this.generations.keys(),
      ...this.listeners.keys(),
    ]);
    for (const entry of this.entries.values()) {
      activeDrawingIds.add(entry.drawingId);
    }
    for (const task of [...this.inFlight.values()]) {
      activeDrawingIds.add(task.drawingId);
      this.cancelTask(task);
    }
    this.queue.length = 0;
    for (const drawingId of activeDrawingIds) {
      this.bumpGeneration(drawingId);
    }
    for (const key of [...this.entries.keys()]) {
      this.deleteEntry(key);
    }
    this.latestReadyByDrawingId.clear();
    this.notifyAll();
  }

  get size(): number {
    return this.entries.size;
  }
}

// --- best-effort upload scheduler --------------------------------------------

export type ScheduledThumbnailTask<TSnapshot> = {
  drawingId: string;
  drawingEtag: string;
  snapshot: TSnapshot;
};

export type ThumbnailUploadSchedulerOptions<TSnapshot> = {
  generate: (snapshot: TSnapshot) => Promise<Blob | null>;
  upload: (
    drawingId: string,
    blob: Blob,
    signal: AbortSignal,
  ) => Promise<DrawingThumbnailInfo>;
  onUploaded: (
    drawingId: string,
    drawingEtag: string,
    blob: Blob,
    thumbEtag: string | null,
  ) => void;
  minIntervalMs?: number;
  now?: () => number;
};

type DrawingUploadState<TSnapshot> = {
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  pending: ScheduledThumbnailTask<TSnapshot> | null;
  pendingImmediate: boolean;
  lastStartedAt: number;
  inFlight: AbortController | null;
  running: boolean;
};

/**
 * Throttles and serializes best-effort thumbnail generation/uploads per
 * drawing. Never throws or blocks autosave; supports AbortSignal cancellation
 * before destructive mutations (delete, restore, sign-out).
 */
export class ThumbnailUploadScheduler<TSnapshot> {
  private readonly generate: ThumbnailUploadSchedulerOptions<TSnapshot>["generate"];
  private readonly upload: ThumbnailUploadSchedulerOptions<TSnapshot>["upload"];
  private readonly onUploaded: ThumbnailUploadSchedulerOptions<TSnapshot>["onUploaded"];
  private readonly minIntervalMs: number;
  private readonly now: () => number;

  private readonly states = new Map<string, DrawingUploadState<TSnapshot>>();
  private signedOut = false;

  constructor(options: ThumbnailUploadSchedulerOptions<TSnapshot>) {
    this.generate = options.generate;
    this.upload = options.upload;
    this.onUploaded = options.onUploaded;
    this.minIntervalMs = options.minIntervalMs ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  private getState(drawingId: string): DrawingUploadState<TSnapshot> {
    let state = this.states.get(drawingId);
    if (!state) {
      state = {
        generation: 0,
        timer: null,
        pending: null,
        pendingImmediate: false,
        lastStartedAt: 0,
        inFlight: null,
        running: false,
      };
      this.states.set(drawingId, state);
    }
    return state;
  }

  schedule(
    task: ScheduledThumbnailTask<TSnapshot>,
    opts: { immediate?: boolean } = {},
  ): void {
    if (this.signedOut) {
      return;
    }
    const state = this.getState(task.drawingId);
    state.pending = task;
    if (opts.immediate) {
      state.pendingImmediate = true;
    }

    if (state.running) {
      return;
    }

    const elapsed =
      state.lastStartedAt > 0 ? this.now() - state.lastStartedAt : Infinity;
    // Yield a macrotask even for immediate schedules so exportToBlob never
    // stalls toast/dialog paint after Save.
    const delay = opts.immediate
      ? 0
      : Math.max(0, this.minIntervalMs - elapsed);

    if (state.timer !== null) {
      if (!opts.immediate) {
        return;
      }
      clearTimeout(state.timer);
      state.timer = null;
    }

    state.timer = setTimeout(() => {
      state.timer = null;
      void this.flush(task.drawingId);
    }, delay);
  }

  private async flush(drawingId: string): Promise<void> {
    const state = this.states.get(drawingId);
    if (!state || this.signedOut || state.running || !state.pending) {
      return;
    }
    const task = state.pending;
    state.pending = null;
    state.pendingImmediate = false;
    state.running = true;
    state.lastStartedAt = this.now();
    const gen = state.generation;
    const controller = new AbortController();
    state.inFlight = controller;

    try {
      const blob = await this.generate(task.snapshot);
      if (
        !blob ||
        controller.signal.aborted ||
        state.generation !== gen ||
        this.signedOut
      ) {
        return;
      }
      const info = await this.upload(task.drawingId, blob, controller.signal);
      if (
        controller.signal.aborted ||
        state.generation !== gen ||
        this.signedOut
      ) {
        return;
      }
      this.onUploaded(
        task.drawingId,
        task.drawingEtag,
        blob,
        info.etag || null,
      );
    } catch (err) {
      if (err instanceof CloudDrawingsError && err.isSignedOut) {
        this.signedOut = true;
      }
      // Best-effort: never disrupt drawing autosave.
    } finally {
      if (state.inFlight === controller) {
        state.inFlight = null;
      }
      state.running = false;
      if (state.pending && !this.signedOut) {
        const wait = state.pendingImmediate
          ? 0
          : Math.max(
              0,
              this.minIntervalMs - (this.now() - state.lastStartedAt),
            );
        state.timer = setTimeout(() => {
          state.timer = null;
          void this.flush(drawingId);
        }, wait);
      }
    }
  }

  cancel(drawingId: string): void {
    const state = this.states.get(drawingId);
    if (!state) {
      return;
    }
    state.generation += 1;
    state.pending = null;
    state.pendingImmediate = false;
    state.lastStartedAt = 0;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.inFlight) {
      state.inFlight.abort();
      state.inFlight = null;
    }
  }

  /**
   * Cancels all pending timers and aborts in-flight uploads. Leaves the
   * scheduler reusable (safe under React 18 StrictMode).
   */
  cancelAll(): void {
    for (const drawingId of [...this.states.keys()]) {
      this.cancel(drawingId);
    }
    this.signedOut = false;
  }

  resetSignedOut(): void {
    this.signedOut = false;
  }
}
