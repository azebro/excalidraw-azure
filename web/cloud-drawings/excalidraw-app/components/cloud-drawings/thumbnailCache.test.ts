import { afterEach, describe, expect, it, vi } from "vitest";

import { CloudDrawingsError } from "../../data/cloudDrawings";

import { ThumbnailCache, ThumbnailUploadScheduler } from "./thumbnailCache";

import type { ThumbnailFetchResult } from "../../data/cloudDrawings";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const makeDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeUrlTracker = () => {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  return {
    created,
    revoked,
    createObjectURL: () => {
      const url = `blob:thumb-${++seq}`;
      created.push(url);
      return url;
    },
    revokeObjectURL: (url: string) => {
      revoked.push(url);
    },
  };
};

describe("ThumbnailCache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("evicts LRU entries and defers revocation until active handles are released", async () => {
    const urls = makeUrlTracker();
    const cache = new ThumbnailCache({
      maxEntries: 2,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: async (id) => ({
        status: 200,
        blob: new Blob([id], { type: "image/webp" }),
        etag: `"t-${id}"`,
      }),
    });

    const r1 = await cache.load("d1", '"e1"').promise;
    const r2 = await cache.load("d2", '"e1"').promise;
    expect(r1.status).toBe("ready");
    expect(r2.status).toBe("ready");
    if (r1.status !== "ready") {
      throw new Error("unreachable");
    }
    cache.retainHandle(r1.handle);

    // Touch d2 so d1 is evicted when d3 loads; d1's URL must stay alive while retained.
    cache.peek("d2", '"e1"');
    await cache.load("d3", '"e1"').promise;
    expect(cache.size).toBe(2);
    expect(urls.revoked).toEqual([]);

    // Releasing UI handle revokes d1 exactly once.
    cache.releaseHandle(r1.handle);
    expect(urls.revoked).toEqual(["blob:thumb-1"]);
    // Extra release is a no-op.
    cache.releaseHandle(r1.handle);
    expect(urls.revoked).toEqual(["blob:thumb-1"]);
  });

  it("reuses object URL safely on 304 even with active refs and mid-flight eviction", async () => {
    const urls = makeUrlTracker();
    const deferred304 = makeDeferred<ThumbnailFetchResult>();
    let calls = 0;

    const cache = new ThumbnailCache({
      maxEntries: 2,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: (id, opts) => {
        calls += 1;
        if (id === "d1" && opts?.ifNoneMatch === '"t1"') {
          return deferred304.promise;
        }
        return Promise.resolve({
          status: 200,
          blob: new Blob([id], { type: "image/webp" }),
          etag: id === "d1" ? '"t1"' : `"t-${id}"`,
        });
      },
    });

    const first = await cache.load("d1", '"e1"').promise;
    expect(first.status).toBe("ready");
    if (first.status !== "ready") {
      throw new Error("unreachable");
    }
    cache.retainHandle(first.handle);

    // Start conditional revalidation for d1 at e2.
    const secondPromise = cache.load("d1", '"e2"').promise;
    // Evict d1@e1 while the 304 request is still in flight.
    await cache.load("d2", '"e1"').promise;
    await cache.load("d3", '"e1"').promise;
    expect(urls.revoked).toEqual([]);

    deferred304.resolve({ status: 304, etag: '"t1"' });
    const second = await secondPromise;
    expect(second.status).toBe("ready");
    if (second.status !== "ready") {
      throw new Error("unreachable");
    }
    expect(second.handle.url).toBe(first.handle.url);
    expect(second.handle.revoked).toBe(false);
    expect(calls).toBe(4);
    expect(urls.created.length).toBe(3);

    // d2 (blob:thumb-2) was the oldest entry when d1@e2 was inserted (maxEntries=2).
    cache.releaseHandle(first.handle);
    expect(urls.revoked).toEqual(["blob:thumb-2"]);
    expect(urls.revoked).not.toContain(first.handle.url);
  });

  it("replaces and revokes old object URL on 200 with a new ETag", async () => {
    const urls = makeUrlTracker();
    let version = 1;
    const cache = new ThumbnailCache({
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: async () => ({
        status: 200,
        blob: new Blob([`v${version}`], { type: "image/webp" }),
        etag: `"t${version++}"`,
      }),
    });

    const r1 = await cache.load("d1", '"e1"').promise;
    const r2 = await cache.load("d1", '"e2"').promise;
    expect(r1.status).toBe("ready");
    expect(r2.status).toBe("ready");
    if (r1.status !== "ready" || r2.status !== "ready") {
      throw new Error("unreachable");
    }
    expect(r2.handle.url).not.toBe(r1.handle.url);
    expect(urls.revoked).toEqual([r1.handle.url]);
  });

  it("seed() cancels in-flight GET so late 404 cannot clobber it and notifies subscribers", async () => {
    const urls = makeUrlTracker();
    const deferredGet = makeDeferred<ThumbnailFetchResult>();
    const cache = new ThumbnailCache({
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: () => deferredGet.promise,
    });

    const notifications: number[] = [];
    const unsubscribe = cache.subscribe("d1", () => notifications.push(1));

    const loadRes = cache.load("d1", '"e1"').promise;
    cache.seed("d1", '"e1"', new Blob(["png"], { type: "image/webp" }), '"t1"');
    deferredGet.resolve({ status: 404 });

    expect(await loadRes).toEqual({ status: "aborted" });
    expect(notifications.length).toBe(1);
    const peek = cache.peek("d1", '"e1"');
    expect(peek?.status).toBe("ready");
    unsubscribe();
  });

  it("caches 404 for missingTtlMs and does not cache transient 5xx errors", async () => {
    vi.useFakeTimers();
    const urls = makeUrlTracker();
    let calls = 0;
    const cache = new ThumbnailCache({
      missingTtlMs: 5_000,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: async (id) => {
        calls += 1;
        if (id === "missing") {
          return { status: 404 };
        }
        throw new CloudDrawingsError("boom", 500);
      },
    });

    expect((await cache.load("missing", '"e1"').promise).status).toBe(
      "missing",
    );
    expect((await cache.load("missing", '"e1"').promise).status).toBe(
      "missing",
    );
    expect(calls).toBe(1);

    vi.advanceTimersByTime(5_001);
    expect(cache.peek("missing", '"e1"')).toBeNull();
    expect((await cache.load("missing", '"e1"').promise).status).toBe(
      "missing",
    );
    expect(calls).toBe(2);

    // 500 error must never be cached as missing.
    expect(await cache.load("err", '"e1"').promise).toEqual({
      status: "error",
      signedOut: false,
    });
    expect(cache.peek("err", '"e1"')).toBeNull();
  });

  it("enforces maxConcurrent and skips queued tasks cancelled before start", async () => {
    const urls = makeUrlTracker();
    const deferreds = new Map<string, Deferred<ThumbnailFetchResult>>();
    const started: string[] = [];

    const cache = new ThumbnailCache({
      maxConcurrent: 2,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: (id) => {
        started.push(id);
        const d = makeDeferred<ThumbnailFetchResult>();
        deferreds.set(id, d);
        return d.promise;
      },
    });

    const t1 = cache.load("d1", '"e1"');
    const t2 = cache.load("d2", '"e1"');
    const t3 = cache.load("d3", '"e1"');
    const t4 = cache.load("d4", '"e1"');

    expect(started).toEqual(["d1", "d2"]);
    t3.cancel();
    expect(await t3.promise).toEqual({ status: "aborted" });

    deferreds.get("d1")!.resolve({
      status: 200,
      blob: new Blob(["1"]),
      etag: '"t1"',
    });
    deferreds.get("d2")!.resolve({
      status: 200,
      blob: new Blob(["2"]),
      etag: '"t2"',
    });
    await Promise.all([t1.promise, t2.promise]);

    expect(started).toEqual(["d1", "d2", "d4"]);
    deferreds.get("d4")!.resolve({
      status: 200,
      blob: new Blob(["4"]),
      etag: '"t4"',
    });
    await t4.promise;
  });

  it("clear() revokes URLs, aborts in-flight requests, and stays reusable (StrictMode)", async () => {
    const urls = makeUrlTracker();
    const cache = new ThumbnailCache({
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: async (id) => ({
        status: 200,
        blob: new Blob([id]),
        etag: `"t-${id}"`,
      }),
    });

    await cache.load("d1", '"e1"').promise;
    cache.clear();
    expect(cache.size).toBe(0);
    expect(urls.revoked).toEqual(["blob:thumb-1"]);

    // Reusable after clear().
    const reloaded = await cache.load("d1", '"e1"').promise;
    expect(reloaded.status).toBe("ready");
    expect(cache.size).toBe(1);
  });

  it("retainHandle returns false for revoked handles, seed replaces prior URL, and invalidate aborts in-flight GET", async () => {
    const urls = makeUrlTracker();
    const deferredGet = makeDeferred<ThumbnailFetchResult>();
    const cache = new ThumbnailCache({
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      fetcher: () => deferredGet.promise,
    });

    cache.seed("d1", '"e1"', new Blob(["a"]), '"t1"');
    const first = cache.peek("d1", '"e1"');
    expect(first?.status).toBe("ready");
    if (!first || first.status !== "ready") {
      throw new Error("unreachable");
    }
    cache.seed("d1", '"e2"', new Blob(["b"]), '"t2"');
    expect(urls.revoked).toEqual([first.handle.url]);
    expect(cache.retainHandle(first.handle)).toBe(false);

    const pending = cache.load("d2", '"e1"');
    cache.invalidate("d2");
    deferredGet.resolve({
      status: 200,
      blob: new Blob(["late"]),
      etag: '"tl"',
    });
    expect(await pending.promise).toEqual({ status: "aborted" });
    expect(cache.peek("d2", '"e1"')).toBeNull();
  });
});

describe("ThumbnailUploadScheduler", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces rapid updates, yields macrotask on immediate, and respects throttle", async () => {
    vi.useFakeTimers();
    const uploaded: string[] = [];
    const blobLabels = new WeakMap<Blob, string>();
    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
    };
    const scheduler = new ThumbnailUploadScheduler<string>({
      minIntervalMs: 10_000,
      generate: async (snap) => {
        const blob = new Blob([snap], { type: "image/webp" });
        blobLabels.set(blob, snap);
        return blob;
      },
      upload: async (id, blob) => {
        uploaded.push(`${id}:${blobLabels.get(blob)}`);
        return {
          id,
          contentType: "image/webp",
          size: blob.size,
          etag: '"t1"',
          updatedAt: new Date().toISOString(),
        };
      },
      onUploaded: () => undefined,
    });

    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e1"', snapshot: "first" },
      { immediate: true },
    );
    expect(uploaded).toEqual([]); // yielded macrotask
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(uploaded).toEqual(["d1:first"]);

    scheduler.schedule({
      drawingId: "d1",
      drawingEtag: '"e2"',
      snapshot: "second",
    });
    scheduler.schedule({
      drawingId: "d1",
      drawingEtag: '"e3"',
      snapshot: "third",
    });
    await vi.advanceTimersByTimeAsync(9_999);
    await flushMicrotasks();
    expect(uploaded).toEqual(["d1:first"]);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(uploaded).toEqual(["d1:first", "d1:third"]);
  });

  it("aborts in-flight upload on cancel and isolates errors", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const onUploaded = vi.fn();
    const scheduler = new ThumbnailUploadScheduler<string>({
      generate: async () => new Blob(["x"], { type: "image/webp" }),
      upload: (_id, _blob, signal) => {
        signals.push(signal);
        return new Promise((_res, rej) => {
          signal.addEventListener("abort", () =>
            rej(new DOMException("aborted", "AbortError")),
          );
        });
      },
      onUploaded,
    });

    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e1"', snapshot: "s" },
      { immediate: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(signals.length).toBe(1);
    expect(signals[0].aborted).toBe(false);

    scheduler.cancel("d1");
    expect(signals[0].aborted).toBe(true);
    expect(onUploaded).not.toHaveBeenCalled();

    // Reusable after cancelAll().
    scheduler.cancelAll();
  });

  it("runs immediate reschedule promptly after cancel while previous upload is settling, and recovers on resetSignedOut", async () => {
    vi.useFakeTimers();
    const abortFirst = makeDeferred<void>();
    const uploaded: string[] = [];
    let attempt = 0;
    const scheduler = new ThumbnailUploadScheduler<string>({
      minIntervalMs: 10_000,
      generate: async () => new Blob(["x"], { type: "image/webp" }),
      upload: async (id, blob, signal) => {
        attempt += 1;
        if (attempt === 1) {
          signal.addEventListener("abort", () => abortFirst.resolve());
          await abortFirst.promise;
          throw new DOMException("aborted", "AbortError");
        }
        if (attempt === 2) {
          uploaded.push(`ok:${id}`);
          return {
            id,
            contentType: "image/webp",
            size: blob.size,
            etag: '"t2"',
            updatedAt: new Date().toISOString(),
          };
        }
        if (attempt === 3) {
          throw new CloudDrawingsError("expired", 401);
        }
        uploaded.push(`after-reset:${id}`);
        return {
          id,
          contentType: "image/webp",
          size: blob.size,
          etag: '"t4"',
          updatedAt: new Date().toISOString(),
        };
      },
      onUploaded: () => undefined,
    });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
    };

    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e1"', snapshot: "s1" },
      { immediate: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    // Cancel while attempt 1 is still running, then schedule immediate post-restore upload.
    scheduler.cancel("d1");
    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e2"', snapshot: "s2" },
      { immediate: true },
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(uploaded).toEqual(["ok:d1"]);

    // 401 pauses uploads until resetSignedOut().
    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e3"', snapshot: "s3" },
      { immediate: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e4"', snapshot: "s4" },
      { immediate: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(uploaded).toEqual(["ok:d1"]);

    scheduler.resetSignedOut();
    scheduler.schedule(
      { drawingId: "d1", drawingEtag: '"e5"', snapshot: "s5" },
      { immediate: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(uploaded).toEqual(["ok:d1", "after-reset:d1"]);
  });
});
