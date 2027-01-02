import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { io as ioClient } from "socket.io-client";
import http from "node:http";
import { Readable } from "node:stream";
import { startServer, loadConfig } from "../src/server.js";
import { createApiHandler, UploadBudget } from "../src/api.js";
import {
  compareVersionIdsDesc,
  createBlobStoreFromContainer,
  createMemoryStore,
  normalizeVersionIdKey,
  streamToBuffer,
} from "../src/blobStore.js";

const quiet = { log() {}, warn() {}, error() {} };
let app;
let base;

before(async () => {
  app = await startServer(
    { ...loadConfig({}), port: 0, storageMode: "memory", sceneLimitBytes: 1024, fileLimitBytes: 512 },
    { logger: quiet },
  );
  base = `http://127.0.0.1:${app.port}`;
});

after(async () => {
  await app.close();
});

const bytes = (...b) => new Uint8Array(b);

test("health", async () => {
  const res = await fetch(`${base}/api/v2/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("scenes: POST returns 16-digit numeric id, GET round-trips bytes", async () => {
  const res = await fetch(`${base}/api/v2/scenes/`, { method: "POST", body: bytes(1, 2, 3) });
  assert.equal(res.status, 200);
  const { id } = await res.json();
  assert.match(id, /^\d{16}$/);

  const get = await fetch(`${base}/api/v2/scenes/${id}`);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual(new Uint8Array(await get.arrayBuffer()), bytes(1, 2, 3));
});

test("scenes: unknown id is 404", async () => {
  assert.equal((await fetch(`${base}/api/v2/scenes/1234`)).status, 404);
});

test("rooms: 404 for new room, PUT then GET, overwrite", async () => {
  assert.equal((await fetch(`${base}/api/v2/rooms/abc123`)).status, 404);
  let res = await fetch(`${base}/api/v2/rooms/abc123`, { method: "PUT", body: bytes(9) });
  assert.deepEqual(await res.json(), { id: "abc123" });
  res = await fetch(`${base}/api/v2/rooms/abc123`, { method: "PUT", body: bytes(8, 7) });
  assert.equal(res.status, 200);
  const get = await fetch(`${base}/api/v2/rooms/abc123`);
  assert.equal(get.headers.get("cache-control"), "no-store");
  assert.deepEqual(new Uint8Array(await get.arrayBuffer()), bytes(8, 7));
});

test("files: prefixed PUT/GET/PATCH timestamp", async () => {
  const url = `${base}/api/v2/files/shareLinks/1111/file-a`;
  let res = await fetch(url, { method: "PUT", body: bytes(5) });
  assert.deepEqual(await res.json(), { id: "file-a", prefix: "shareLinks" });
  res = await fetch(url);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes(5));

  res = await fetch(`${url}/timestamp`, { method: "PATCH" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.id, "file-a");
  assert.ok(body.updatedAt);

  res = await fetch(`${base}/api/v2/files/shareLinks/1111/missing/timestamp`, { method: "PATCH" });
  assert.equal(res.status, 404);
});

test("files: rooms prefix falls back to legacy flat key", async () => {
  await fetch(`${base}/api/v2/files/legacy1`, { method: "PUT", body: bytes(4, 2) });
  const res = await fetch(`${base}/api/v2/files/rooms/roomx/legacy1`);
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes(4, 2));
  assert.equal((await fetch(`${base}/api/v2/files/shareLinks/x/legacy1`)).status, 404);
  assert.equal((await fetch(`${base}/api/v2/files/rooms/roomx/legacy1/timestamp`, { method: "PATCH" })).status, 200);
});

test("validation: bad prefix, traversal, wrong method", async () => {
  assert.equal((await fetch(`${base}/api/v2/files/other/1/2`)).status, 404);
  assert.equal((await fetch(`${base}/api/v2/rooms/..%2F..%2Fsecret`)).status, 404);
  assert.equal((await fetch(`${base}/api/v2/rooms/a.b`)).status, 404);
  const res = await fetch(`${base}/api/v2/rooms/abc`, { method: "DELETE" });
  assert.equal(res.status, 405);
  assert.match(res.headers.get("allow"), /GET/);
});

test("body limit returns 413 with RequestTooLargeError", async () => {
  const res = await fetch(`${base}/api/v2/scenes/`, { method: "POST", body: new Uint8Array(2048) });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error_class, "RequestTooLargeError");
});

test("files have their own (smaller) limit", async () => {
  const ok = await fetch(`${base}/api/v2/files/rooms/r/f1`, { method: "PUT", body: new Uint8Array(500) });
  assert.equal(ok.status, 200);
  const big = await fetch(`${base}/api/v2/files/rooms/r/f2`, { method: "PUT", body: new Uint8Array(600) });
  assert.equal(big.status, 413);
});

test("upload budget: concurrent uploads beyond budget get 503", async () => {
  const app2 = await startServer(
    { ...loadConfig({}), port: 0, storageMode: "memory", sceneLimitBytes: 1000, uploadBudgetBytes: 1500 },
    { logger: quiet },
  );
  try {
    // First upload declares 1000 bytes but only sends half -> holds budget.
    const held = http.request({ port: app2.port, method: "PUT", path: "/api/v2/rooms/hold", headers: { "content-length": 1000 } });
    held.on("error", () => {});
    held.write(Buffer.alloc(500));
    await new Promise((r) => setTimeout(r, 100));
    const res = await fetch(`http://127.0.0.1:${app2.port}/api/v2/rooms/second`, { method: "PUT", body: new Uint8Array(800) });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "2");
    held.end(Buffer.alloc(500));
    await new Promise((r) => held.on("response", (resp) => { resp.resume(); resp.on("end", r); }));
    // Budget released -> succeeds now.
    const again = await fetch(`http://127.0.0.1:${app2.port}/api/v2/rooms/second`, { method: "PUT", body: new Uint8Array(800) });
    assert.equal(again.status, 200);
  } finally {
    await app2.close();
  }
});

test("upload budget: bytes stay reserved until the handler is done", async () => {
  const store = createMemoryStore();
  let unblock;
  const gate = new Promise((r) => (unblock = r));
  let putEntered, putDone;
  const entered = new Promise((r) => (putEntered = r));
  const done = new Promise((r) => (putDone = r));
  const slow = { ...store, async put(...args) { putEntered(); await gate; try { return await store.put(...args); } finally { putDone(); } } };
  const app2 = await startServer(
    { ...loadConfig({}), port: 0, sceneLimitBytes: 1000, uploadBudgetBytes: 1500 },
    { store: slow, logger: quiet },
  );
  try {
    const url = (id) => `http://127.0.0.1:${app2.port}/api/v2/rooms/${id}`;
    // Fully received, but still being written to storage -> still counted,
    // even after the client gives up and disconnects.
    const abort = new AbortController();
    const first = fetch(url("first"), { method: "PUT", body: new Uint8Array(800), signal: abort.signal }).catch((e) => e);
    await entered;
    assert.equal((await fetch(url("second"), { method: "PUT", body: new Uint8Array(800) })).status, 503);
    abort.abort();
    await first;
    // Give the server time to see the disconnect.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await fetch(url("second"), { method: "PUT", body: new Uint8Array(800) })).status, 503);
    unblock();
    await done;
    await new Promise((r) => setImmediate(r));
    assert.equal((await fetch(url("second"), { method: "PUT", body: new Uint8Array(800) })).status, 200);
  } finally {
    await app2.close();
  }
});

test("upload budget: guards negative, float, and non-integer sizes", () => {
  assert.throws(() => new UploadBudget(-1), RangeError);
  assert.throws(() => new UploadBudget(1.5), RangeError);
  const budget = new UploadBudget(100);
  assert.throws(() => budget.tryAcquire(-10), RangeError);
  assert.throws(() => budget.tryAcquire(1.5), RangeError);
  assert.throws(() => budget.tryAcquire(NaN), RangeError);
  assert.throws(() => budget.tryAcquire(Number.MAX_SAFE_INTEGER + 1), RangeError);
  assert.equal(budget.used, 0);
  assert.equal(budget.tryAcquire(40), true);
  budget.release(-10);
  budget.release(1.5);
  assert.equal(budget.used, 40);
  budget.release(40);
  assert.equal(budget.used, 0);
});

test("readBody: malformed or negative Content-Length is rejected without corrupting UploadBudget", async () => {
  const store = createMemoryStore();
  const budget = new UploadBudget(1024);
  const handle = createApiHandler({
    store,
    limits: { scene: 512, file: 256, drawing: 512 },
    budget,
    logger: quiet,
  });

  async function invoke(method, url, headers, body = "") {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    req.method = method;
    req.url = url;
    req.headers = headers;
    let status = 0;
    const outHeaders = {};
    const chunks = [];
    const res = {
      headersSent: false,
      setHeader(k, v) { outHeaders[k.toLowerCase()] = v; },
      writeHead(code, hdrs = {}) {
        status = code;
        this.headersSent = true;
        for (const [k, v] of Object.entries(hdrs)) outHeaders[k.toLowerCase()] = v;
      },
      end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); },
      destroy() {},
    };
    await handle(req, res);
    return { status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  }

  for (const badLength of ["-100", "-1", "12.5", "abc", "", "10\n", ["10", "20"]]) {
    const res = await invoke("POST", "/api/v2/scenes/", { "content-length": badLength }, "abc");
    assert.equal(res.status, 400, `expected 400 for content-length=${JSON.stringify(badLength)}`);
    assert.equal(res.body.error, "Invalid Content-Length");
    assert.equal(budget.used, 0);
  }

  // Also verify JSON routes (readJson) preserve Invalid Content-Length instead of swallowing it.
  const testUser = "11111111-2222-3333-4444-555555555555";
  const jsonRes = await invoke(
    "POST",
    "/api/v2/me/workspaces",
    { "x-ms-client-principal-id": testUser, "content-length": "-50" },
    JSON.stringify({ name: "Alpha" }),
  );
  assert.equal(jsonRes.status, 400);
  assert.equal(jsonRes.body.error, "Invalid Content-Length");
  assert.equal(budget.used, 0);

  // Digits-only Content-Length exceeding MAX_SAFE_INTEGER -> 413 Payload Too Large.
  const hugeRes = await invoke("POST", "/api/v2/scenes/", { "content-length": "99999999999999999999" }, "abc");
  assert.equal(hugeRes.status, 413);
  assert.equal(hugeRes.body.error_class, "RequestTooLargeError");
  assert.equal(budget.used, 0);

  // Valid OWS-padded Content-Length succeeds and releases budget cleanly.
  const okRes = await invoke("POST", "/api/v2/scenes/", { "content-length": " 3\t" }, "abc");
  assert.equal(okRes.status, 200);
  assert.equal(budget.used, 0);
});

test("health returns 503 when storage is unreachable; init retries", async () => {
  const store = createMemoryStore();
  let initCalls = 0;
  let healthy = true;
  const flaky = {
    ...store,
    async init() { if (++initCalls < 3) throw new Error("rbac not propagated"); },
    async ping() { if (!healthy) throw new Error("down"); },
  };
  const app2 = await startServer({ ...loadConfig({}), port: 0, initTimeoutMs: 20000 }, { store: flaky, logger: quiet });
  try {
    assert.equal(initCalls, 3);
    assert.equal((await fetch(`http://127.0.0.1:${app2.port}/api/v2/health`)).status, 200);
    healthy = false;
    assert.equal((await fetch(`http://127.0.0.1:${app2.port}/api/v2/health`)).status, 503);
    assert.equal((await fetch(`http://127.0.0.1:${app2.port}/healthz`)).status, 200);
  } finally {
    await app2.close();
  }
});

// --- per-user drawings ---------------------------------------------------------

const ALICE = "11111111-2222-3333-4444-555555555555";
const BOB = "99999999-8888-7777-6666-555555555555";
const as = (userId, extra = {}) => ({
  "x-ms-client-principal-id": userId,
  "x-ms-client-principal-name": `${userId.slice(0, 4)}@example.com`,
  ...extra,
});
const scene = (n) => JSON.stringify({ type: "excalidraw", version: 2, elements: [{ id: `e${n}` }], appState: {}, files: {} });

test("drawings: require an Easy Auth identity", async () => {
  assert.equal((await fetch(`${base}/api/v2/me`)).status, 401);
  assert.equal((await fetch(`${base}/api/v2/me/drawings`)).status, 401);
  const bad = await fetch(`${base}/api/v2/me/drawings`, { headers: { "x-ms-client-principal-id": "../evil" } });
  assert.equal(bad.status, 401);
  const me = await fetch(`${base}/api/v2/me`, { headers: as(ALICE) });
  assert.deepEqual(await me.json(), { id: ALICE, name: "1111@example.com" });
});

test("drawings: create, list, get, update, rename, delete", async () => {
  let res = await fetch(`${base}/api/v2/me/drawings?name=${encodeURIComponent("  Plan ✏️ \n v1 ")}`, {
    method: "POST",
    headers: as(ALICE),
    body: scene(1),
  });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.match(created.id, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(created.name, "Plan ✏️ v1");
  assert.equal(res.headers.get("etag"), created.etag);

  res = await fetch(`${base}/api/v2/me/drawings`, { headers: as(ALICE) });
  const { drawings } = await res.json();
  assert.equal(drawings.length, 1);
  assert.equal(drawings[0].id, created.id);
  assert.equal(drawings[0].name, "Plan ✏️ v1");
  assert.equal(drawings[0].size, Buffer.byteLength(scene(1)));

  const url = `${base}/api/v2/me/drawings/${created.id}`;
  res = await fetch(url, { headers: as(ALICE) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("etag"), created.etag);
  assert.equal(decodeURIComponent(res.headers.get("x-drawing-name")), "Plan ✏️ v1");
  assert.equal(await res.text(), scene(1));

  res = await fetch(url, { method: "PUT", headers: as(ALICE, { "if-match": created.etag }), body: scene(2) });
  assert.equal(res.status, 200);
  const updated = await res.json();
  assert.notEqual(updated.etag, created.etag);
  assert.equal(updated.name, "Plan ✏️ v1", "name kept when not supplied");

  // Stale etag -> conflict, data unchanged.
  res = await fetch(url, { method: "PUT", headers: as(ALICE, { "if-match": created.etag }), body: scene(3) });
  assert.equal(res.status, 412);
  assert.equal(await (await fetch(url, { headers: as(ALICE) })).text(), scene(2));

  res = await fetch(url, { method: "PATCH", headers: as(ALICE), body: JSON.stringify({ name: "Renamed" }) });
  assert.equal(res.status, 200);
  const renamed = await res.json();
  assert.equal(renamed.name, "Renamed");
  assert.notEqual(renamed.etag, updated.etag);
  // Rename with stale etag conflicts too.
  res = await fetch(url, { method: "PATCH", headers: as(ALICE, { "if-match": updated.etag }), body: JSON.stringify({ name: "x" }) });
  assert.equal(res.status, 412);

  res = await fetch(`${url}?name=Final`, { method: "PUT", headers: as(ALICE, { "if-match": renamed.etag }), body: scene(4) });
  assert.equal((await res.json()).name, "Final");

  assert.equal((await fetch(url, { method: "DELETE", headers: as(ALICE) })).status, 204);
  assert.equal((await fetch(url, { headers: as(ALICE) })).status, 404);
  assert.equal((await fetch(url, { method: "DELETE", headers: as(ALICE) })).status, 404);
  // PUT never resurrects a deleted drawing.
  assert.equal((await fetch(url, { method: "PUT", headers: as(ALICE), body: scene(5) })).status, 404);
});

test("drawings: duplicate copies personal and workspace drawings safely", async () => {
  await withServer(async (call) => {
    // Personal drawing duplicate.
    let res = await call(ALICE, "POST", "/me/drawings?name=Roadmap", scene(1));
    assert.equal(res.status, 201);
    const orig = res.body;

    res = await call(ALICE, "POST", `/me/drawings/${orig.id}/duplicate`);
    assert.equal(res.status, 201);
    const copy = res.body;
    assert.notEqual(copy.id, orig.id);
    assert.equal(copy.name, "Roadmap (copy)");
    assert.equal(copy.workspaceId, null);
    assert.equal(res.headers.get("etag"), copy.etag);
    assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${copy.id}`)).body, JSON.parse(scene(1)));

    // Independence: modifying copy does not alter original.
    await call(ALICE, "PUT", `/me/drawings/${copy.id}`, scene(9), { "if-match": copy.etag });
    assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${orig.id}`)).body, JSON.parse(scene(1)));

    // Missing & cross-user isolation.
    assert.equal((await call(BOB, "POST", `/me/drawings/${orig.id}/duplicate`)).status, 404);
    assert.equal((await call(ALICE, "POST", "/me/drawings/nonexistent/duplicate")).status, 404);

    // Workspace drawing inherits workspaceId.
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Product" })).body;
    const wsOrig = (await call(ALICE, "POST", `/me/drawings?name=Spec&workspaceId=${ws.id}`, scene(2))).body;
    res = await call(ALICE, "POST", `/me/drawings/${wsOrig.id}/duplicate`);
    assert.equal(res.status, 201);
    const wsCopy = res.body;
    assert.equal(wsCopy.workspaceId, ws.id);
    assert.equal(wsCopy.name, "Spec (copy)");

    // UTF-16 surrogate pair boundary (112 ASCII + 🚀 = 114 code units, suffix " (copy)" = 7).
    const emojiName = `${"a".repeat(112)}🚀`;
    const emojiOrig = (
      await call(ALICE, "POST", `/me/drawings?name=${encodeURIComponent(emojiName)}`, scene(3))
    ).body;
    res = await call(ALICE, "POST", `/me/drawings/${emojiOrig.id}/duplicate`);
    assert.equal(res.status, 201);
    const emojiCopy = res.body;
    assert.equal(emojiCopy.name, `${"a".repeat(112)} (copy)`);
    assert.ok(emojiCopy.name.length <= 120);
  });

  // Deleting workspace (deleteMode: "delete") -> 409 before opening source stream.
  let failId = "";
  const memStore2 = createMemoryStore();
  const failingStore = {
    ...memStore2,
    async delete(name) {
      if (failId && name.endsWith(`/${failId}`)) throw new Error("transient delete failure");
      return memStore2.delete(name);
    },
  };
  await withServer(
    async (call2) => {
      const ws2 = (await call2(ALICE, "POST", "/me/workspaces", { name: "Temp" })).body;
      const d1 = (await call2(ALICE, "POST", `/me/drawings?name=A&workspaceId=${ws2.id}`, scene(4))).body;
      const d2 = (await call2(ALICE, "POST", `/me/drawings?name=B&workspaceId=${ws2.id}`, scene(5))).body;
      failId = d1.id;
      // Force deleteMode: "delete" by failing the first delete attempt.
      const rawDel = await call2(ALICE, "DELETE", `/me/workspaces/${ws2.id}?drawings=delete`);
      assert.equal(rawDel.status, 500);
      const dupFrozen = await call2(ALICE, "POST", `/me/drawings/${d2.id}/duplicate`);
      assert.equal(dupFrozen.status, 409);
    },
    { store: failingStore },
  );
});

test("drawings: duplicate enforces drawing size limit and UploadBudget", async () => {
  const store = createMemoryStore();
  const baseUser = ALICE;
  const big = JSON.stringify({ elements: [], pad: "x".repeat(400) });
  await store.put(`users/${baseUser}/drawings/oversized`, Buffer.from(big), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Huge") },
  });
  await withServer(
    async (call) => {
      const res = await call(baseUser, "POST", "/me/drawings/oversized/duplicate");
      assert.equal(res.status, 413);
    },
    { store, drawingLimitBytes: 200 },
  );

  // UploadBudget exhaustion -> 503 + Retry-After: 2.
  const store2 = createMemoryStore();
  const medium = JSON.stringify({ elements: [], pad: "y".repeat(250) });
  await store2.put(`users/${baseUser}/drawings/med`, Buffer.from(medium), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Medium") },
  });
  await withServer(
    async (call) => {
      const res = await call(baseUser, "POST", "/me/drawings/med/duplicate");
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "2");
    },
    { store: store2, drawingLimitBytes: 1000, uploadBudgetBytes: 100 },
  );
});

test("drawings: duplicate rejects negative blob length without throwing RangeError", async () => {
  const store = createMemoryStore();
  await store.put(`users/${ALICE}/drawings/neg`, Buffer.from(scene(1)), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Neg") },
  });
  const negStore = {
    ...store,
    async openRead(name) {
      const b = await store.openRead(name);
      if (!b) return null;
      const errStream = new Readable({
        read() {},
        destroy(err, cb) {
          setImmediate(() => this.emit("error", new Error("async destroy error")));
          cb(err);
        },
      });
      return { ...b, stream: errStream, length: -1 };
    },
  };
  await withServer(
    async (call) => {
      const res = await call(ALICE, "POST", "/me/drawings/neg/duplicate");
      assert.equal(res.status, 413);
      // Let setImmediate run to verify async stream destroy error does not crash.
      await new Promise((r) => setImmediate(r));
    },
    { store: negStore },
  );
});

test("drawings: duplicate handles premature stream close and releases UploadBudget", async () => {
  const store = createMemoryStore();
  await store.put(`users/${ALICE}/drawings/premature`, Buffer.from(scene(1)), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Premature") },
  });
  const closedStore = {
    ...store,
    async openRead(name) {
      const b = await store.openRead(name);
      if (!b) return null;
      const stream = new Readable({ read() {} });
      setImmediate(() => stream.emit("close"));
      return { ...b, stream, length: 50 };
    },
  };
  await withServer(
    async (call) => {
      const res = await call(ALICE, "POST", "/me/drawings/premature/duplicate");
      assert.equal(res.status, 500);
      // Subsequent small request succeeds (budget was released).
      const ok = await call(ALICE, "POST", "/me/drawings?name=After", scene(2));
      assert.equal(ok.status, 201);
    },
    { store: closedStore, uploadBudgetBytes: 200 },
  );
});

test("drawings: duplicate cleans up new blob if workspace assignment fails", async () => {
  const baseStore = createMemoryStore();
  const wsStore = {
    ...baseStore,
    async put(name, data, opts) {
      if (name.endsWith("/workspaces.json")) {
        throw new Error("simulated index failure");
      }
      return baseStore.put(name, data, opts);
    },
  };
  const wsId = "ws-assign-fail";
  await baseStore.put(
    `users/${ALICE}/workspaces.json`,
    Buffer.from(
      JSON.stringify({
        version: 1,
        workspaces: [{ id: wsId, name: "Team", createdAt: "2026-01-01", deleteMode: null }],
        assignments: { orig1: wsId },
      }),
    ),
    { contentType: "application/json" },
  );
  await baseStore.put(`users/${ALICE}/drawings/orig1`, Buffer.from(scene(1)), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Orig") },
  });
  await withServer(
    async (call) => {
      const res = await call(ALICE, "POST", "/me/drawings/orig1/duplicate");
      assert.equal(res.status, 503);
      const list = await baseStore.list(`users/${ALICE}/drawings/`);
      assert.deepEqual(
        list.map((b) => b.name),
        [`users/${ALICE}/drawings/orig1`],
        "orphan copy must be deleted when assignNew fails",
      );
    },
    { store: wsStore },
  );
});

test("drawings: users are isolated from each other", async () => {
  const res = await fetch(`${base}/api/v2/me/drawings?name=secret`, { method: "POST", headers: as(ALICE), body: scene(1) });
  const { id } = await res.json();
  const url = `${base}/api/v2/me/drawings/${id}`;
  assert.equal((await fetch(url, { headers: as(BOB) })).status, 404);
  assert.equal((await fetch(url, { method: "PUT", headers: as(BOB), body: scene(2) })).status, 404);
  assert.equal((await fetch(url, { method: "DELETE", headers: as(BOB) })).status, 404);
  const list = await (await fetch(`${base}/api/v2/me/drawings`, { headers: as(BOB) })).json();
  assert.deepEqual(list.drawings, []);
  assert.equal((await fetch(url, { headers: as(ALICE) })).status, 200);
});

// --- per-user shape library ---------------------------------------------------

const libItem = (id, name = `Item ${id}`) => ({
  id,
  name,
  status: "published",
  created: 1700000000000,
  elements: [{ id: `el-${id}`, type: "rectangle", x: 0, y: 0, width: 100, height: 60 }],
});
const libraryPayload = (items) => JSON.stringify({ type: "excalidrawlib", version: 2, libraryItems: items });

test("library: auth, 404, 405, create, get, If-None-Match, If-Match, empty, isolation", async () => {
  await withServer(async (call) => {
    assert.equal((await call(null, "GET", "/me/library")).status, 401);
    assert.equal((await call(null, "PUT", "/me/library", libraryPayload([]))).status, 401);
    assert.equal((await call(ALICE, "DELETE", "/me/library")).status, 405);

    const missing = await call(ALICE, "GET", "/me/library");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "Library not found");

    // If-Match on missing blob -> 412 (both "*" and specific ETag).
    const missingWild = await call(ALICE, "PUT", "/me/library", libraryPayload([libItem("a")]), { "if-match": "*" });
    assert.equal(missingWild.status, 412);
    assert.equal(missingWild.body.error, "Library was changed elsewhere");
    const missingEtag = await call(ALICE, "PUT", "/me/library", libraryPayload([libItem("a")]), { "if-match": '"0xDEAD"' });
    assert.equal(missingEtag.status, 412);

    // If-None-Match: * creates; second If-None-Match: * -> 412.
    const created = await call(ALICE, "PUT", "/me/library/", libraryPayload([libItem("a")]), { "if-none-match": "*" });
    assert.equal(created.status, 200);
    assert.equal(created.body.itemCount, 1);
    assert.equal(created.headers.get("etag"), created.body.etag);

    const race = await call(ALICE, "PUT", "/me/library", libraryPayload([libItem("b")]), { "if-none-match": "*" });
    assert.equal(race.status, 412);
    assert.equal(race.body.error, "Library was changed elsewhere");

    // GET round-trips JSON + headers; trailing slash parity.
    const fetched = await call(ALICE, "GET", "/me/library/");
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("cache-control"), "no-store");
    assert.equal(fetched.headers.get("etag"), created.body.etag);
    assert.ok(fetched.headers.get("x-library-updated-at"));
    assert.deepEqual(fetched.body, JSON.parse(libraryPayload([libItem("a")])));

    // Bob is isolated; library.json never leaks into /me/drawings or /me/trash.
    assert.equal((await call(BOB, "GET", "/me/library")).status, 404);
    assert.deepEqual((await call(ALICE, "GET", "/me/drawings")).body.drawings, []);
    assert.deepEqual((await call(ALICE, "GET", "/me/trash")).body.drawings, []);

    // If-Match: stale -> 412, weak/unquoted -> 200, "*" -> 200, empty array -> 200.
    const stale = await call(ALICE, "PUT", "/me/library", libraryPayload([libItem("b")]), { "if-match": '"0xOLD"' });
    assert.equal(stale.status, 412);
    assert.equal(stale.body.error, "Library was changed elsewhere");

    const unquoted = created.body.etag.replace(/"/g, "");
    const weakUpdate = await call(ALICE, "PUT", "/me/library", libraryPayload([libItem("a"), libItem("b")]), {
      "if-match": `W/"${unquoted}"`,
    });
    assert.equal(weakUpdate.status, 200);
    assert.equal(weakUpdate.body.itemCount, 2);

    const wildUpdate = await call(ALICE, "PUT", "/me/library", libraryPayload([libItem("c")]), { "if-match": "*" });
    assert.equal(wildUpdate.status, 200);

    const emptyUpdate = await call(ALICE, "PUT", "/me/library", libraryPayload([]), {
      "if-match": wildUpdate.body.etag,
    });
    assert.equal(emptyUpdate.status, 200);
    assert.equal(emptyUpdate.body.itemCount, 0);
    assert.deepEqual((await call(ALICE, "GET", "/me/library")).body.libraryItems, []);
  });
});

test("library: validation, LIBRARY_LIMIT_BYTES (413), and UploadBudget (503)", async () => {
  await withServer(async (call) => {
    const badPayloads = [
      "not json",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ libraryItems: "nope" }),
      JSON.stringify({ libraryItems: [null] }),
      JSON.stringify({ libraryItems: [{ id: "", elements: [] }] }),
      JSON.stringify({ libraryItems: [{ id: "x".repeat(129), elements: [] }] }),
      JSON.stringify({ libraryItems: [{ id: "a", elements: "nope" }] }),
      JSON.stringify({ libraryItems: [{ id: "a", elements: [null] }] }),
      JSON.stringify({ libraryItems: [{ id: "a", elements: [[]] }] }),
      JSON.stringify({ libraryItems: Array.from({ length: 5001 }, (_, i) => ({ id: `i${i}`, elements: [] })) }),
    ];
    for (const body of badPayloads) {
      const res = await call(ALICE, "PUT", "/me/library", body);
      assert.equal(res.status, 400, `expected 400 for body=${body.slice(0, 60)}`);
    }

    // Header validation.
    assert.equal(
      (await call(ALICE, "PUT", "/me/library", libraryPayload([]), { "if-match": "*", "if-none-match": "*" })).status,
      400,
    );
    assert.equal(
      (await call(ALICE, "PUT", "/me/library", libraryPayload([]), { "if-none-match": '"abc"' })).status,
      400,
    );
    assert.equal(
      (await call(ALICE, "PUT", "/me/library", libraryPayload([]), { "if-match": "   " })).status,
      400,
    );
  });

  // LIBRARY_LIMIT_BYTES -> 413 RequestTooLargeError.
  await withServer(
    async (call) => {
      const big = libraryPayload([libItem("big", "x".repeat(300))]);
      const res = await call(ALICE, "PUT", "/me/library", big);
      assert.equal(res.status, 413);
      assert.equal(res.body.error_class, "RequestTooLargeError");
    },
    { libraryLimitBytes: 150 },
  );

  // UploadBudget -> 503 + Retry-After: 2.
  await withServer(
    async (call) => {
      const med = libraryPayload([libItem("med", "y".repeat(250))]);
      const res = await call(ALICE, "PUT", "/me/library", med);
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "2");
    },
    { libraryLimitBytes: 1000, uploadBudgetBytes: 100 },
  );
});

// --- per-user editor preferences ----------------------------------------------

test("preferences: auth, 404, 405, create, get, If-None-Match, If-Match, canonical JSON, isolation", async () => {
  await withServer(async (call) => {
    // Requires authenticated user.
    assert.equal((await call(null, "GET", "/me/preferences")).status, 401);
    assert.equal((await call(null, "PUT", "/me/preferences", { themeMode: "dark" })).status, 401);

    // 404 when absent.
    const missing = await call(ALICE, "GET", "/me/preferences");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "Preferences not found");

    // 405 on unsupported methods.
    const del = await call(ALICE, "DELETE", "/me/preferences");
    assert.equal(del.status, 405);
    assert.match(del.headers.get("allow"), /GET/);
    assert.match(del.headers.get("allow"), /PUT/);
    assert.equal((await call(ALICE, "POST", "/me/preferences", {})).status, 405);

    // If-Match: * fails when blob does not exist yet.
    assert.equal((await call(ALICE, "PUT", "/me/preferences", { themeMode: "dark" }, { "if-match": "*" })).status, 412);

    // Create with If-None-Match: *.
    const initial = {
      themeMode: "dark",
      gridModeEnabled: true,
      gridSize: 24,
      gridStep: 4,
      defaultElementStyles: {
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "dashed",
        roughness: 0,
        fontFamily: 5,
        opacity: 80,
      },
    };
    const created = await call(ALICE, "PUT", "/me/preferences", initial, { "if-none-match": "*" });
    assert.equal(created.status, 200);
    assert.equal(created.headers.get("etag"), created.body.etag);
    assert.ok(created.body.updatedAt);
    assert.deepEqual(created.body.preferences, { version: 1, ...initial });
    assert.equal(created.body.size, Buffer.byteLength(JSON.stringify({ version: 1, ...initial })));

    // Duplicate If-None-Match: * -> 412.
    const race = await call(ALICE, "PUT", "/me/preferences", { themeMode: "light" }, { "if-none-match": "*" });
    assert.equal(race.status, 412);
    assert.equal(race.body.error, "Preferences were changed elsewhere");

    // GET round-trips canonical JSON + headers; trailing slash parity.
    const fetched = await call(ALICE, "GET", "/me/preferences/");
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("cache-control"), "no-store");
    assert.equal(fetched.headers.get("etag"), created.body.etag);
    assert.ok(fetched.headers.get("x-preferences-updated-at"));
    assert.deepEqual(fetched.body, { version: 1, ...initial });

    // Bob is isolated; preferences.json never leaks into /me/drawings or /me/trash.
    assert.equal((await call(BOB, "GET", "/me/preferences")).status, 404);
    assert.deepEqual((await call(ALICE, "GET", "/me/drawings")).body.drawings, []);
    assert.deepEqual((await call(ALICE, "GET", "/me/trash")).body.drawings, []);

    // If-Match: stale -> 412, weak/unquoted -> 200, "*" -> 200, unconditional -> 200.
    const stale = await call(ALICE, "PUT", "/me/preferences", { themeMode: "system" }, { "if-match": '"0xOLD"' });
    assert.equal(stale.status, 412);
    assert.equal(stale.body.error, "Preferences were changed elsewhere");

    const unquoted = created.body.etag.replace(/"/g, "");
    const weakUpdate = await call(
      ALICE,
      "PUT",
      "/me/preferences",
      { themeMode: "system", defaultElementStyles: {} },
      { "if-match": `W/"${unquoted}"` },
    );
    assert.equal(weakUpdate.status, 200);
    assert.deepEqual(weakUpdate.body.preferences, { version: 1, themeMode: "system" });

    const wildUpdate = await call(ALICE, "PUT", "/me/preferences", { gridModeEnabled: false }, { "if-match": "*" });
    assert.equal(wildUpdate.status, 200);
    assert.deepEqual(wildUpdate.body.preferences, { version: 1, gridModeEnabled: false });

    const overwrite = await call(ALICE, "PUT", "/me/preferences", { themeMode: "light" });
    assert.equal(overwrite.status, 200);
    assert.deepEqual((await call(ALICE, "GET", "/me/preferences")).body, { version: 1, themeMode: "light" });
  });
});

test("preferences: strict allowlist validation, META_LIMIT (413), and UploadBudget (503)", async () => {
  await withServer(async (call) => {
    const badPayloads = [
      "not json",
      "[]",
      "null",
      JSON.stringify({ unknownKey: true }),
      '{"__proto__":{"polluted":true}}',
      JSON.stringify({ constructor: {} }),
      JSON.stringify({ version: 2 }),
      JSON.stringify({ version: "1" }),
      JSON.stringify({ themeMode: "auto" }),
      JSON.stringify({ gridModeEnabled: "true" }),
      JSON.stringify({ gridSize: 0 }),
      JSON.stringify({ gridSize: 201 }),
      JSON.stringify({ gridSize: 10.5 }),
      JSON.stringify({ gridSize: "20" }),
      JSON.stringify({ gridStep: 0 }),
      JSON.stringify({ gridStep: 21 }),
      JSON.stringify({ gridStep: 2.5 }),
      JSON.stringify({ defaultElementStyles: null }),
      JSON.stringify({ defaultElementStyles: [] }),
      JSON.stringify({ defaultElementStyles: { unknownStyle: 1 } }),
      '{"defaultElementStyles":{"__proto__":{"x":1}}}',
      JSON.stringify({ defaultElementStyles: { strokeColor: "red" } }),
      JSON.stringify({ defaultElementStyles: { strokeColor: "url(javascript:alert(1))" } }),
      JSON.stringify({ defaultElementStyles: { backgroundColor: "#12" } }),
      JSON.stringify({ defaultElementStyles: { fillStyle: "dots" } }),
      JSON.stringify({ defaultElementStyles: { strokeWidth: 0 } }),
      JSON.stringify({ defaultElementStyles: { strokeWidth: 21 } }),
      JSON.stringify({ defaultElementStyles: { strokeStyle: "wavy" } }),
      JSON.stringify({ defaultElementStyles: { roughness: -1 } }),
      JSON.stringify({ defaultElementStyles: { roughness: 3 } }),
      JSON.stringify({ defaultElementStyles: { roughness: 1.5 } }),
      JSON.stringify({ defaultElementStyles: { fontFamily: 4 } }),
      JSON.stringify({ defaultElementStyles: { fontFamily: 99 } }),
      JSON.stringify({ defaultElementStyles: { opacity: -1 } }),
      JSON.stringify({ defaultElementStyles: { opacity: 101 } }),
      JSON.stringify({ defaultElementStyles: { opacity: 50.5 } }),
    ];
    for (const body of badPayloads) {
      const res = await call(ALICE, "PUT", "/me/preferences", body);
      assert.equal(res.status, 400, `expected 400 for body=${body}`);
    }

    // Valid edge cases accepted (including -0 normalization via raw JSON).
    const edgeCases = [
      { defaultElementStyles: { strokeColor: "transparent", backgroundColor: "#fff" } },
      { defaultElementStyles: { strokeColor: "#1e1e1eff", strokeWidth: 0.5, roughness: 0, opacity: 0 } },
      { defaultElementStyles: { strokeWidth: 20, roughness: 2, opacity: 100 } },
    ];
    for (const body of edgeCases) {
      const res = await call(ALICE, "PUT", "/me/preferences", body);
      assert.equal(res.status, 200, `expected 200 for ${JSON.stringify(body)}`);
    }
    const negZero = await call(ALICE, "PUT", "/me/preferences", '{"defaultElementStyles":{"roughness":-0,"opacity":-0}}');
    assert.equal(negZero.status, 200);
    assert.equal(Object.is(negZero.body.preferences.defaultElementStyles.roughness, 0), true);
    assert.equal(Object.is(negZero.body.preferences.defaultElementStyles.opacity, 0), true);

    for (const ff of [1, 2, 3, 5, 6, 7, 8, 9, 10]) {
      const res = await call(ALICE, "PUT", "/me/preferences", { defaultElementStyles: { fontFamily: ff } });
      assert.equal(res.status, 200, `expected fontFamily=${ff} to be accepted`);
    }

    // Header validation.
    assert.equal(
      (await call(ALICE, "PUT", "/me/preferences", { themeMode: "light" }, { "if-match": "*", "if-none-match": "*" })).status,
      400,
    );
    assert.equal(
      (await call(ALICE, "PUT", "/me/preferences", { themeMode: "light" }, { "if-none-match": '"abc"' })).status,
      400,
    );
    assert.equal(
      (await call(ALICE, "PUT", "/me/preferences", { themeMode: "light" }, { "if-match": "   " })).status,
      400,
    );

    // Oversized (> 8 KiB META_LIMIT) -> 413 RequestTooLargeError.
    const oversized = JSON.stringify({ themeMode: "dark", pad: "x".repeat(9000) });
    const tooBig = await call(ALICE, "PUT", "/me/preferences", oversized);
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error_class, "RequestTooLargeError");
  });

  // UploadBudget -> 503 + Retry-After: 2.
  await withServer(
    async (call) => {
      const res = await call(ALICE, "PUT", "/me/preferences", { themeMode: "dark" });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "2");
    },
    { uploadBudgetBytes: 10 },
  );
});

// --- version history & trash restore ------------------------------------------

test("versions: list, cap at 50, read, restore preserves history and current name", async () => {
  await withServer(async (call) => {
    const d1 = (await call(ALICE, "POST", "/me/drawings?name=Draft", scene(1))).body;
    const d2 = (await call(ALICE, "PUT", `/me/drawings/${d1.id}`, scene(2), { "if-match": d1.etag })).body;
    const renamed = (
      await call(ALICE, "PATCH", `/me/drawings/${d1.id}`, { name: "Renamed" }, { "if-match": d2.etag })
    ).body;
    const d3 = (await call(ALICE, "PUT", `/me/drawings/${d1.id}`, scene(3), { "if-match": renamed.etag })).body;

    // List versions newest-first (with trailing slash parity).
    const listed = await call(ALICE, "GET", `/me/drawings/${d1.id}/versions/`);
    assert.equal(listed.status, 200);
    const { versions } = listed.body;
    assert.equal(versions.length, 4);
    assert.equal(versions[0].isCurrentVersion, true);
    assert.equal(versions[0].name, "Renamed");
    assert.equal(versions[3].isCurrentVersion, false);
    assert.equal(versions[3].name, "Draft");
    for (let i = 1; i < versions.length; i++) {
      assert.equal(versions[i].isCurrentVersion, false);
      assert.ok(compareVersionIdsDesc(versions[i - 1].versionId, versions[i].versionId) <= 0);
    }

    // Read oldest version with metadata & version headers.
    const oldestId = versions[3].versionId;
    const oldRes = await call(ALICE, "GET", `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}`);
    assert.equal(oldRes.status, 200);
    assert.deepEqual(oldRes.body, JSON.parse(scene(1)));
    assert.equal(decodeURIComponent(oldRes.headers.get("x-drawing-name")), "Draft");
    assert.equal(oldRes.headers.get("x-drawing-version-id"), oldestId);
    assert.equal(oldRes.headers.get("cache-control"), "no-store");

    // Validation: missing version, malformed versionId, invalid calendar date.
    const missingVid = "2020-01-01T00:00:00.0000000Z";
    const missingRes = await call(ALICE, "GET", `/me/drawings/${d1.id}/versions/${encodeURIComponent(missingVid)}`);
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.body.error, "Version not found");

    assert.equal((await call(ALICE, "GET", `/me/drawings/${d1.id}/versions/%2E%2E`)).status, 404);
    for (const bad of ["not-a-timestamp", "a%2Fb", "2026-01-01T00%00:00:00Z", "2026-02-30T00:00:00Z", "2026-99-99T99:99:99Z", "2026-01-01T00:00:00.00000000Z"]) {
      const badRes = await call(ALICE, "GET", `/me/drawings/${d1.id}/versions/${bad}`);
      assert.equal(badRes.status, 400, `expected 400 for versionId=${bad}`);
    }

    // Cross-user isolation on versions.
    assert.equal((await call(BOB, "GET", `/me/drawings/${d1.id}/versions`)).status, 404);
    assert.equal((await call(BOB, "GET", `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}`)).status, 404);
    assert.equal(
      (await call(BOB, "POST", `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}/restore`)).status,
      404,
    );

    // Stale If-Match -> 412 fast-fail before overwriting.
    const conflictRes = await call(
      ALICE,
      "POST",
      `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}/restore`,
      undefined,
      { "if-match": d1.etag },
    );
    assert.equal(conflictRes.status, 412);

    // Valid restore creates a new current version, preserves history & current name.
    const restored = await call(
      ALICE,
      "POST",
      `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}/restore`,
      undefined,
      { "if-match": d3.etag },
    );
    assert.equal(restored.status, 200);
    assert.equal(restored.body.name, "Renamed");
    assert.equal(restored.headers.get("etag"), restored.body.etag);
    assert.notEqual(restored.body.etag, d3.etag);
    assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${d1.id}`)).body, JSON.parse(scene(1)));

    const afterVersions = (await call(ALICE, "GET", `/me/drawings/${d1.id}/versions`)).body.versions;
    assert.equal(afterVersions.length, 5);
    assert.equal(afterVersions[0].isCurrentVersion, true);

    // Wildcard If-Match restores cleanly too.
    const latestPrev = afterVersions[1].versionId;
    const wildcardRestore = await call(
      ALICE,
      "POST",
      `/me/drawings/${d1.id}/versions/${encodeURIComponent(latestPrev)}/restore`,
      undefined,
      { "if-match": "*" },
    );
    assert.equal(wildcardRestore.status, 200);
    assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${d1.id}`)).body, JSON.parse(scene(3)));

    // Weak/unquoted If-Match matching current ETag is accepted and forwarded canonically.
    const unquotedEtag = wildcardRestore.body.etag.replace(/"/g, "");
    const weakRestore = await call(
      ALICE,
      "POST",
      `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}/restore`,
      undefined,
      { "if-match": `W/"${unquotedEtag}"` },
    );
    assert.equal(weakRestore.status, 200);
    assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${d1.id}`)).body, JSON.parse(scene(1)));

    // Cap at 50 versions newest-first.
    let etag = weakRestore.body.etag;
    for (let i = 0; i < 55; i++) {
      etag = (await call(ALICE, "PUT", `/me/drawings/${d1.id}`, scene(100 + i), { "if-match": etag })).body.etag;
    }
    const capped = (await call(ALICE, "GET", `/me/drawings/${d1.id}/versions`)).body.versions;
    assert.equal(capped.length, 50);
    assert.equal(capped[0].isCurrentVersion, true);

    // Deleted drawing returns 404 for version listing/read/restore.
    assert.equal((await call(ALICE, "DELETE", `/me/drawings/${d1.id}`)).status, 204);
    assert.equal((await call(ALICE, "GET", `/me/drawings/${d1.id}/versions`)).status, 404);
    assert.equal((await call(ALICE, "GET", `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}`)).status, 404);
    assert.equal(
      (await call(ALICE, "POST", `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldestId)}/restore`)).status,
      404,
    );
  });
});

test("versions & trash: enforce drawing size limit and UploadBudget", async () => {
  const store = createMemoryStore();
  const big = JSON.stringify({ elements: [], pad: "x".repeat(400) });
  const etag1 = await store.put(`users/${ALICE}/drawings/oversized`, Buffer.from(big), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Big") },
  });
  const etag2 = await store.put(`users/${ALICE}/drawings/oversized`, Buffer.from(scene(1)), {
    ifMatch: etag1,
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Big") },
  });
  const { versions } = await store.listVersions(`users/${ALICE}/drawings/oversized`);
  const oldBigId = versions[1].versionId;

  await withServer(
    async (call) => {
      const r = await call(
        ALICE,
        "POST",
        `/me/drawings/oversized/versions/${encodeURIComponent(oldBigId)}/restore`,
        undefined,
        { "if-match": etag2 },
      );
      assert.equal(r.status, 413);
    },
    { store, drawingLimitBytes: 200 },
  );

  // Restore from trash enforces size limit too.
  await store.put(`users/${ALICE}/drawings/oversized`, Buffer.from(big), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Big") },
  });
  await store.delete(`users/${ALICE}/drawings/oversized`);
  await withServer(
    async (call) => {
      assert.equal((await call(ALICE, "POST", "/me/trash/oversized/restore")).status, 413);
    },
    { store, drawingLimitBytes: 200 },
  );

  // UploadBudget exhaustion -> 503 + Retry-After: 2 for both restore routes.
  const store2 = createMemoryStore();
  const med = JSON.stringify({ elements: [], pad: "y".repeat(250) });
  await store2.put(`users/${ALICE}/drawings/med`, Buffer.from(med), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Med") },
  });
  const medV1 = (await store2.listVersions(`users/${ALICE}/drawings/med`)).versions[0].versionId;
  await store2.put(`users/${ALICE}/drawings/med`, Buffer.from(scene(1)), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Med") },
  });
  await withServer(
    async (call) => {
      const r = await call(ALICE, "POST", `/me/drawings/med/versions/${encodeURIComponent(medV1)}/restore`);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "2");
    },
    { store: store2, drawingLimitBytes: 1000, uploadBudgetBytes: 100 },
  );
  await store2.put(`users/${ALICE}/drawings/med`, Buffer.from(med), {
    contentType: "application/json",
    metadata: { name: encodeURIComponent("Med") },
  });
  await store2.delete(`users/${ALICE}/drawings/med`);
  await withServer(
    async (call) => {
      const r = await call(ALICE, "POST", "/me/trash/med/restore");
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "2");
    },
    { store: store2, drawingLimitBytes: 1000, uploadBudgetBytes: 100 },
  );
});

test("trash: list (null and non-null deletedAt), sorting, restore, 409, 404, isolation", async () => {
  const store = createMemoryStore();
  await withServer(
    async (call) => {
      const a = (await call(ALICE, "POST", "/me/drawings?name=VersionDemoted", scene(1))).body;
      const b = (await call(ALICE, "POST", "/me/drawings?name=SoftDeleted", scene(2))).body;
      const active = (await call(ALICE, "POST", "/me/drawings?name=StillActive", scene(3))).body;
      assert.equal((await call(ALICE, "DELETE", `/me/drawings/${a.id}`)).status, 204);
      store._markSoftDeleted(`users/${ALICE}/drawings/${b.id}`, new Date("2026-12-30T10:00:00.000Z"));

      // Trash listing (with trailing slash).
      const trashRes = await call(ALICE, "GET", "/me/trash/");
      assert.equal(trashRes.status, 200);
      assert.equal(trashRes.body.drawings.length, 2);
      const itemA = trashRes.body.drawings.find((d) => d.id === a.id);
      const itemB = trashRes.body.drawings.find((d) => d.id === b.id);
      assert.equal(itemA.deletedAt, null);
      assert.equal(itemB.deletedAt, "2026-12-30T10:00:00.000Z");
      assert.equal(itemA.name, "VersionDemoted");
      assert.equal(itemB.name, "SoftDeleted");
      // VersionDemoted (updatedAt=now) sorts before SoftDeleted (deletedAt=2026-12-30).
      assert.equal(trashRes.body.drawings[0].id, a.id);
      assert.equal(trashRes.body.drawings[1].id, b.id);

      // Cross-user isolation.
      assert.deepEqual((await call(BOB, "GET", "/me/trash")).body.drawings, []);
      assert.equal((await call(BOB, "POST", `/me/trash/${a.id}/restore`)).status, 404);

      // Missing & already-active restore responses.
      const missingRes = await call(ALICE, "POST", "/me/trash/missing-id/restore");
      assert.equal(missingRes.status, 404);
      assert.equal(missingRes.body.error, "Deleted drawing not found");
      assert.equal((await call(ALICE, "POST", `/me/trash/${active.id}/restore`)).status, 409);

      // Restore version-demoted drawing.
      const rA = await call(ALICE, "POST", `/me/trash/${a.id}/restore`);
      assert.equal(rA.status, 200);
      assert.equal(rA.body.id, a.id);
      assert.equal(rA.body.workspaceId, null);
      assert.equal(rA.headers.get("etag"), rA.body.etag);
      assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${a.id}`)).body, JSON.parse(scene(1)));
      assert.equal((await call(ALICE, "POST", `/me/trash/${a.id}/restore`)).status, 409);

      // Restore soft-deleted drawing.
      const rB = await call(ALICE, "POST", `/me/trash/${b.id}/restore`);
      assert.equal(rB.status, 200);
      assert.deepEqual((await call(ALICE, "GET", `/me/drawings/${b.id}`)).body, JSON.parse(scene(2)));
      assert.deepEqual((await call(ALICE, "GET", "/me/trash")).body.drawings, []);
    },
    { store },
  );
});

test("trash: restoring a drawing from a deleting workspace persists cleanup to Personal", async () => {
  const inner = createMemoryStore();
  let failId = "";
  const store = {
    ...inner,
    async delete(name) {
      if (failId && name.endsWith(`/${failId}`)) throw new Error("transient delete failure");
      return inner.delete(name);
    },
  };
  await withServer(
    async (call) => {
      const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Dying" })).body;
      const d1 = (await call(ALICE, "POST", `/me/drawings?name=One&workspaceId=${ws.id}`, scene(1))).body;
      const d2 = (await call(ALICE, "POST", `/me/drawings?name=Two&workspaceId=${ws.id}`, scene(2))).body;
      failId = d2.id;
      assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 500);

      // d1 was deleted while ws still has deleteMode: "delete" and assignment d1 -> ws.id.
      const restored = await call(ALICE, "POST", `/me/trash/${d1.id}/restore`);
      assert.equal(restored.status, 200);
      assert.equal(restored.body.workspaceId, null);

      // Retrying workspace deletion must finish deleting d2 WITHOUT re-deleting restored d1.
      failId = "";
      assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 204);
      const list = await drawingList(call, ALICE);
      assert.deepEqual(
        list.map((d) => [d.id, d.workspaceId]),
        [[d1.id, null]],
      );
    },
    { store },
  );
});

test("trash: restoreDrawing serialises undelete + assignment cleanup with workspace delete", async () => {
  const inner = createMemoryStore();
  const events = [];
  let gate = null;
  const store = {
    ...inner,
    async undelete(name, opts) {
      if (gate) {
        const wait = gate;
        gate = null;
        events.push("restore:undeleting");
        await wait;
      }
      const res = await inner.undelete(name, opts);
      events.push("restore:undeleted");
      return res;
    },
    async list(prefix) {
      if (events.includes("restore:undeleting") && prefix.endsWith("/drawings/")) {
        events.push("wsDelete:listed");
      }
      return inner.list(prefix);
    },
    async delete(name) {
      if (name.includes("/drawings/")) events.push("wsDelete:delete");
      return inner.delete(name);
    },
  };
  await withServer(
    async (call) => {
      const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Race" })).body;
      const d1 = (await call(ALICE, "POST", `/me/drawings?name=Racy&workspaceId=${ws.id}`, scene(1))).body;
      // Simulate partial workspace delete leaving d1 deleted while assignment remains.
      await inner.delete(`users/${ALICE}/drawings/${d1.id}`);
      events.length = 0;
      let release;
      gate = new Promise((r) => (release = r));
      const restoreReq = call(ALICE, "POST", `/me/trash/${d1.id}/restore`);
      while (!events.includes("restore:undeleting")) await new Promise((r) => setTimeout(r, 5));
      const wsDelReq = call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(events, ["restore:undeleting"], "workspace delete must wait for restore lock");
      release();
      const restored = await restoreReq;
      assert.equal(restored.status, 200);
      assert.equal(restored.body.workspaceId, ws.id);
      const deleted = await wsDelReq;
      assert.equal(deleted.status, 204);
      assert.deepEqual(events.slice(0, 2), ["restore:undeleting", "restore:undeleted"]);
    },
    { store },
  );
});

test("blobStore (mock Azure container): prefix filtering, fractional sort, and undelete branches", async () => {
  assert.equal(normalizeVersionIdKey("2026-12-31T14:23:15Z"), "2026-12-31T14:23:15.0000000Z");
  assert.equal(normalizeVersionIdKey("2026-12-31T14:23:15.9Z"), "2026-12-31T14:23:15.9000000Z");
  assert.ok(compareVersionIdsDesc("2026-12-31T14:23:15.95Z", "2026-12-31T14:23:15.9Z") < 0);
  assert.ok(compareVersionIdsDesc("2026-12-31T14:23:15.5Z", "2026-12-31T14:23:15Z") < 0);

  // Prefix collision & fractional-second ordering in listVersions.
  const entries = [
    {
      name: "users/u1/drawings/abc",
      versionId: "2026-12-31T14:23:15Z",
      isCurrentVersion: false,
      deleted: false,
      metadata: { name: "v0" },
      properties: { contentLength: 10, lastModified: new Date("2026-12-31T14:23:15Z") },
    },
    {
      name: "users/u1/drawings/abc",
      versionId: "2026-12-31T14:23:15.9Z",
      isCurrentVersion: false,
      deleted: false,
      metadata: { name: "v1" },
      properties: { contentLength: 11, lastModified: new Date("2026-12-31T14:23:15Z") },
    },
    {
      name: "users/u1/drawings/abc",
      versionId: "2026-12-31T14:23:15.95Z",
      isCurrentVersion: true,
      deleted: false,
      metadata: { name: "v2" },
      properties: { contentLength: 12, lastModified: new Date("2026-12-31T14:23:15Z") },
    },
    {
      name: "users/u1/drawings/abcdef",
      versionId: "2026-12-31T15:00:00Z",
      isCurrentVersion: true,
      deleted: false,
      metadata: { name: "other" },
      properties: { contentLength: 99, lastModified: new Date("2026-12-31T15:00:00Z") },
    },
  ];
  const makeContainer = (listItems, hooks = {}) => ({
    async createIfNotExists() {},
    async getProperties() {},
    async *listBlobsFlat() {
      for (const item of listItems) yield item;
    },
    getBlockBlobClient(name) {
      return {
        async undelete() {
          hooks.undelete?.(name);
        },
        async getProperties() {
          return hooks.getProperties?.(name);
        },
        async uploadData(data, opts) {
          return hooks.uploadData?.(name, data, opts) ?? { etag: '"0xNEW"' };
        },
        withVersion(vid) {
          return {
            async download() {
              return hooks.downloadVersion?.(name, vid);
            },
          };
        },
      };
    },
  });

  const storePrefix = createBlobStoreFromContainer(makeContainer(entries));
  const lv = await storePrefix.listVersions("users/u1/drawings/abc");
  assert.equal(lv.exists, true);
  assert.deepEqual(
    lv.versions.map((v) => v.versionId),
    ["2026-12-31T14:23:15.95Z", "2026-12-31T14:23:15.9Z", "2026-12-31T14:23:15Z"],
  );

  // Branch A: deleted: true + versionId -> calls undelete(), downloads version, uploads current.
  const callsA = [];
  const storeA = createBlobStoreFromContainer(
    makeContainer(
      [
        {
          name: "users/u1/drawings/softv",
          versionId: "2026-12-01T00:00:00.0000000Z",
          isCurrentVersion: false,
          deleted: true,
          metadata: { name: "SoftV" },
          properties: { contentLength: 2, lastModified: new Date("2026-12-01T00:00:00Z"), deletedOn: new Date("2026-12-15T00:00:00Z") },
        },
      ],
      {
        undelete: (n) => callsA.push(`undelete:${n}`),
        downloadVersion: (n, v) => {
          callsA.push(`download:${n}@${v}`);
          return { contentLength: 2, readableStreamBody: Readable.from([Buffer.from("{}")]), etag: '"0x1"', metadata: { name: "SoftV" }, lastModified: new Date() };
        },
        uploadData: (n, data, opts) => {
          callsA.push(`upload:${n}:${data.toString()}:${opts.conditions.ifNoneMatch}`);
          return { etag: '"0xRESTORED"' };
        },
      },
    ),
  );
  const resA = await storeA.undelete("users/u1/drawings/softv");
  assert.equal(resA.etag, '"0xRESTORED"');
  assert.deepEqual(callsA, [
    "undelete:users/u1/drawings/softv",
    "download:users/u1/drawings/softv@2026-12-01T00:00:00.0000000Z",
    "upload:users/u1/drawings/softv:{}:*",
  ]);

  // Branch B: deleted: true + no versionId (soft-delete-only account) -> calls undelete() + getProperties().
  const callsB = [];
  const storeB = createBlobStoreFromContainer(
    makeContainer(
      [
        {
          name: "users/u1/drawings/softonly",
          isCurrentVersion: false,
          deleted: true,
          metadata: { name: "SoftOnly" },
          properties: { contentLength: 4, lastModified: new Date("2026-12-01T00:00:00Z"), deletedOn: new Date("2026-12-15T00:00:00Z") },
        },
      ],
      {
        undelete: (n) => callsB.push(`undelete:${n}`),
        getProperties: (n) => {
          callsB.push(`props:${n}`);
          return { etag: '"0xPROP"', contentLength: 4, metadata: { name: "SoftOnly" }, lastModified: new Date("2026-12-01T00:00:00Z") };
        },
      },
    ),
  );
  const resB = await storeB.undelete("users/u1/drawings/softonly");
  assert.equal(resB.etag, '"0xPROP"');
  assert.deepEqual(callsB, ["undelete:users/u1/drawings/softonly", "props:users/u1/drawings/softonly"]);

  // Branch C: version purged between listBlobsFlat and openReadVersion -> returns null.
  const storeC = createBlobStoreFromContainer(
    makeContainer(
      [
        {
          name: "users/u1/drawings/gone",
          versionId: "2026-12-01T00:00:00.0000000Z",
          isCurrentVersion: false,
          deleted: false,
          metadata: { name: "Gone" },
          properties: { contentLength: 2, lastModified: new Date() },
        },
      ],
      {
        downloadVersion: () => {
          const err = new Error("BlobNotFound");
          err.statusCode = 404;
          throw err;
        },
      },
    ),
  );
  assert.equal(await storeC.undelete("users/u1/drawings/gone"), null);
});

test("drawings: validation and limits", async () => {
  let res = await fetch(`${base}/api/v2/me/drawings`, { method: "POST", headers: as(ALICE), body: "not json" });
  assert.equal(res.status, 400);
  res = await fetch(`${base}/api/v2/me/drawings`, { method: "POST", headers: as(ALICE), body: "{}" });
  assert.equal(res.status, 400);
  res = await fetch(`${base}/api/v2/me/drawings?name=${"n".repeat(500)}`, { method: "POST", headers: as(ALICE), body: scene(1) });
  const { id, name } = await res.json();
  assert.equal(name.length, 120);
  res = await fetch(`${base}/api/v2/me/drawings/${id}`, { method: "PATCH", headers: as(ALICE), body: "{}" });
  assert.equal(res.status, 400);
  res = await fetch(`${base}/api/v2/me/drawings/${id}`, { method: "PATCH", headers: as(ALICE), body: JSON.stringify({ name: "   " }) });
  assert.equal((await res.json()).name, "Untitled drawing");
  assert.equal((await fetch(`${base}/api/v2/me/drawings/a.b`, { headers: as(ALICE) })).status, 404);
  res = await fetch(`${base}/api/v2/me/drawings`, { method: "DELETE", headers: as(ALICE) });
  assert.equal(res.status, 405);
});

test("drawings: own size limit, DEV_USER_ID fallback", async () => {
  const app2 = await startServer(
    { ...loadConfig({ DEV_USER_ID: "dev-user" }), port: 0, storageMode: "memory", drawingLimitBytes: 200 },
    { logger: quiet },
  );
  try {
    const b = `http://127.0.0.1:${app2.port}/api/v2`;
    assert.deepEqual(await (await fetch(`${b}/me`)).json(), { id: "dev-user", name: "Local developer" });
    assert.equal((await fetch(`${b}/me/drawings`, { method: "POST", body: scene(1) })).status, 201);
    const big = JSON.stringify({ elements: [], pad: "x".repeat(300) });
    assert.equal((await fetch(`${b}/me/drawings`, { method: "POST", body: big })).status, 413);
    // Real Easy Auth header still wins over the fallback.
    const list = await (await fetch(`${b}/me/drawings`, { headers: as(BOB) })).json();
    assert.deepEqual(list.drawings, []);
  } finally {
    await app2.close();
  }
});

// --- workspaces ---------------------------------------------------------------

async function withServer(fn, { store, ...config } = {}) {
  const s = await startServer({ ...loadConfig({}), port: 0, storageMode: "memory", ...config }, { logger: quiet, store });
  try {
    const b = `http://127.0.0.1:${s.port}/api/v2`;
    const call = async (user, method, path, body, headers = {}) => {
      const res = await fetch(`${b}${path}`, {
        method,
        headers: user ? as(user, headers) : headers,
        body:
          body === undefined
            ? undefined
            : typeof body === "string" || body instanceof Uint8Array
              ? body
              : JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, body: data, headers: res.headers };
    };
    const rawFetch = (path, init = {}) => fetch(`${b}${path}`, init);
    await fn(call, rawFetch);
  } finally {
    await s.close();
  }
}

const newDrawing = async (call, user, name, workspaceId) => {
  const qs = `?name=${encodeURIComponent(name)}${workspaceId ? `&workspaceId=${workspaceId}` : ""}`;
  return call(user, "POST", `/me/drawings${qs}`, scene(1));
};
const drawingList = async (call, user) => (await call(user, "GET", "/me/drawings")).body.drawings;
const workspaceList = async (call, user) => (await call(user, "GET", "/me/workspaces")).body.workspaces;

test("workspaces: create, list, rename, validation and limits", async () => {
  await withServer(async (call) => {
    assert.deepEqual(await workspaceList(call, ALICE), [], "no index blob yet means no workspaces");
    let res = await call(ALICE, "POST", "/me/workspaces", { name: "  Project \n Alpha " });
    assert.equal(res.status, 201);
    const alpha = res.body;
    assert.equal(alpha.name, "Project Alpha");
    assert.match(alpha.id, /^[A-Za-z0-9_-]{12}$/);
    assert.equal(alpha.deleteMode, null);
    assert.ok(Date.parse(alpha.createdAt));

    for (const name of ["", "   ", 42]) {
      assert.equal((await call(ALICE, "POST", "/me/workspaces", { name })).status, 400);
    }
    assert.equal((await call(ALICE, "POST", "/me/workspaces", { name: "x".repeat(121) })).status, 400);
    assert.equal((await call(ALICE, "POST", "/me/workspaces", { name: "y".repeat(120) })).status, 201);
    res = await call(ALICE, "POST", "/me/workspaces", { name: " personal " });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /reserved/);
    res = await call(ALICE, "POST", "/me/workspaces", { name: "PROJECT alpha" });
    assert.equal(res.status, 409, "names are unique case-insensitively");
    assert.equal((await call(ALICE, "POST", "/me/workspaces", "not json")).status, 400);

    // Rename: same rules, uniqueness excludes itself.
    res = await call(ALICE, "PATCH", `/me/workspaces/${alpha.id}`, { name: "project ALPHA" });
    assert.equal(res.status, 200);
    assert.equal(res.body.name, "project ALPHA");
    res = await call(ALICE, "POST", "/me/workspaces", { name: "Beta" });
    const beta = res.body;
    assert.equal((await call(ALICE, "PATCH", `/me/workspaces/${beta.id}`, { name: "Project Alpha" })).status, 409);
    assert.equal((await call(ALICE, "PATCH", `/me/workspaces/${beta.id}`, { name: "Personal" })).status, 400);
    assert.equal((await call(ALICE, "PATCH", `/me/workspaces/${beta.id}`, { name: "" })).status, 400);
    assert.equal((await call(ALICE, "PATCH", "/me/workspaces/nope", { name: "Gamma" })).status, 404);
    assert.equal((await call(ALICE, "PATCH", "/me/workspaces/a.b", { name: "Gamma" })).status, 404);

    // At most 50 workspaces (3 exist).
    for (let i = 0; i < 47; i++) {
      assert.equal((await call(ALICE, "POST", "/me/workspaces", { name: `ws ${i}` })).status, 201);
    }
    res = await call(ALICE, "POST", "/me/workspaces", { name: "one too many" });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /at most 50/);
    assert.equal((await workspaceList(call, ALICE)).length, 50);
    assert.equal((await call(ALICE, "DELETE", "/me/workspaces")).status, 405);
  });
});

test("workspaces: create in a workspace, move, and moving keeps the drawing untouched", async () => {
  await withServer(async (call) => {
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Alpha" })).body;
    const personal = (await newDrawing(call, ALICE, "Loose")).body;
    assert.equal(personal.workspaceId, null);
    let res = await newDrawing(call, ALICE, "In alpha", ws.id);
    assert.equal(res.status, 201);
    const inWs = res.body;
    assert.equal(inWs.workspaceId, ws.id);
    assert.equal((await newDrawing(call, ALICE, "Nowhere", "missing")).status, 404);
    assert.equal((await newDrawing(call, ALICE, "Bad", "a.b")).status, 400);
    assert.equal((await drawingList(call, ALICE)).length, 2, "failed creates leave no blob");

    let list = await drawingList(call, ALICE);
    assert.deepEqual(
      Object.fromEntries(list.map((d) => [d.name, d.workspaceId])),
      { Loose: null, "In alpha": ws.id },
    );

    // Move into the workspace: content, name, ID, ETag and updatedAt unchanged.
    const before = list.find((d) => d.id === personal.id);
    await new Promise((r) => setTimeout(r, 5));
    res = await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, { workspaceId: ws.id });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { id: personal.id, workspaceId: ws.id });
    const after = (await drawingList(call, ALICE)).find((d) => d.id === personal.id);
    assert.deepEqual(after, { ...before, workspaceId: ws.id });
    res = await call(ALICE, "GET", `/me/drawings/${personal.id}`);
    assert.equal(res.headers.get("etag"), before.etag);
    assert.deepEqual(res.body, JSON.parse(scene(1)));

    // Autosave with the pre-move ETag still works and keeps the assignment;
    // so does a rename.
    res = await call(ALICE, "PUT", `/me/drawings/${personal.id}`, scene(2), { "if-match": before.etag });
    assert.equal(res.status, 200);
    res = await call(ALICE, "PATCH", `/me/drawings/${personal.id}`, { name: "Renamed" }, { "if-match": res.body.etag });
    assert.equal(res.status, 200);
    list = await drawingList(call, ALICE);
    assert.equal(list.find((d) => d.id === personal.id).workspaceId, ws.id);
    assert.equal(list.find((d) => d.id === personal.id).name, "Renamed");

    // Back to Personal; errors.
    res = await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, { workspaceId: null });
    assert.deepEqual(res.body, { id: personal.id, workspaceId: null });
    assert.equal((await drawingList(call, ALICE)).find((d) => d.id === personal.id).workspaceId, null);
    assert.equal((await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, { workspaceId: "missing" })).status, 404);
    assert.equal((await call(ALICE, "PUT", "/me/drawings/missing/workspace", { workspaceId: ws.id })).status, 404);
    assert.equal((await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, { workspaceId: "a/b" })).status, 400);
    assert.equal((await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, {})).status, 400);
    assert.equal((await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, { workspaceId: 5 })).status, 400);
    // Rename and move can't be mixed in one (non-atomic) request.
    res = await call(ALICE, "PATCH", `/me/drawings/${personal.id}`, { name: "x", workspaceId: ws.id });
    assert.equal(res.status, 400);

    // Deleting a drawing drops its assignment.
    assert.equal((await call(ALICE, "DELETE", `/me/drawings/${inWs.id}`)).status, 204);
    res = await call(ALICE, "PUT", `/me/drawings/${personal.id}/workspace`, { workspaceId: ws.id });
    assert.equal(res.status, 200);
    assert.deepEqual((await drawingList(call, ALICE)).map((d) => d.workspaceId), [ws.id]);
  });
});

test("workspaces: bulk move reports per-drawing failures", async () => {
  await withServer(async (call) => {
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Alpha" })).body;
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await newDrawing(call, ALICE, `d${i}`)).body.id);
    let res = await call(ALICE, "POST", "/me/drawing-moves", { ids: [...ids, "missing"], workspaceId: ws.id });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.moved, ids);
    assert.deepEqual(res.body.failed, [{ id: "missing", error: "Drawing not found" }]);
    assert.ok((await drawingList(call, ALICE)).every((d) => d.workspaceId === ws.id));

    res = await call(ALICE, "POST", "/me/drawing-moves", { ids: ids.slice(0, 2), workspaceId: null });
    assert.deepEqual(res.body.moved, ids.slice(0, 2));
    const byId = Object.fromEntries((await drawingList(call, ALICE)).map((d) => [d.id, d.workspaceId]));
    assert.deepEqual(byId, { [ids[0]]: null, [ids[1]]: null, [ids[2]]: ws.id });

    assert.equal((await call(ALICE, "POST", "/me/drawing-moves", { ids, workspaceId: "missing" })).status, 404);
    assert.equal((await call(ALICE, "POST", "/me/drawing-moves", { ids: [], workspaceId: null })).status, 400);
    assert.equal((await call(ALICE, "POST", "/me/drawing-moves", { ids })).status, 400);
    assert.equal((await call(ALICE, "POST", "/me/drawing-moves", { ids: ["a.b"], workspaceId: null })).status, 400);
    assert.equal((await call(ALICE, "GET", "/me/drawing-moves")).status, 405);

    // 50 maximum-length IDs fit the metadata body limit; 51 are refused.
    const longIds = Array.from({ length: 50 }, (_, i) => `${i}`.padStart(128, "x"));
    res = await call(ALICE, "POST", "/me/drawing-moves", { ids: longIds, workspaceId: ws.id });
    assert.equal(res.status, 200);
    assert.equal(res.body.failed.length, 50);
    res = await call(ALICE, "POST", "/me/drawing-moves", { ids: [...longIds, "y"], workspaceId: ws.id });
    assert.equal(res.status, 400);
  });
});

test("workspaces: delete empty, unassign, and delete with drawings", async () => {
  await withServer(async (call) => {
    const empty = (await call(ALICE, "POST", "/me/workspaces", { name: "Empty" })).body;
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${empty.id}`)).status, 204);
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${empty.id}`)).status, 404);

    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Alpha" })).body;
    const d1 = (await newDrawing(call, ALICE, "one", ws.id)).body;
    const d2 = (await newDrawing(call, ALICE, "two", ws.id)).body;
    let res = await call(ALICE, "DELETE", `/me/workspaces/${ws.id}`);
    assert.equal(res.status, 409);
    assert.equal(res.body.drawingCount, 2);
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=keep`)).status, 400);

    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=unassign`)).status, 204);
    assert.deepEqual(await workspaceList(call, ALICE), []);
    let list = await drawingList(call, ALICE);
    assert.deepEqual(list.map((d) => d.workspaceId), [null, null]);

    // The name is free again; recreate and delete with drawings.
    const again = (await call(ALICE, "POST", "/me/workspaces", { name: "alpha" })).body;
    await call(ALICE, "POST", "/me/drawing-moves", { ids: [d1.id], workspaceId: again.id });
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${again.id}?drawings=delete`)).status, 204);
    list = await drawingList(call, ALICE);
    assert.deepEqual(list.map((d) => [d.id, d.workspaceId]), [[d2.id, null]]);
    assert.equal((await call(ALICE, "GET", `/me/drawings/${d1.id}`)).status, 404);

    // A workspace whose drawings were all deleted counts as empty.
    const ws3 = (await call(ALICE, "POST", "/me/workspaces", { name: "Gamma" })).body;
    const d3 = (await newDrawing(call, ALICE, "three", ws3.id)).body;
    await call(ALICE, "DELETE", `/me/drawings/${d3.id}`);
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws3.id}`)).status, 204);
  });
});

test("workspaces: delete with drawings is retry-safe and freezes the workspace", async () => {
  const inner = createMemoryStore();
  let failDeletes = 0;
  const store = {
    ...inner,
    async delete(name) {
      if (name.includes("/drawings/") && failDeletes > 0 && --failDeletes === 0) {
        throw new Error("simulated storage outage");
      }
      return inner.delete(name);
    },
  };
  await withServer(async (call) => {
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Alpha" })).body;
    const other = (await call(ALICE, "POST", "/me/workspaces", { name: "Other" })).body;
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await newDrawing(call, ALICE, `d${i}`, ws.id)).body.id);
    const loose = (await newDrawing(call, ALICE, "loose")).body;

    failDeletes = 2; // the second drawing delete fails
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 500);
    let wsList = await workspaceList(call, ALICE);
    assert.equal(wsList.find((w) => w.id === ws.id).deleteMode, "delete");

    // Membership is frozen while the delete is pending.
    const remaining = (await drawingList(call, ALICE)).filter((d) => d.workspaceId === ws.id).map((d) => d.id);
    assert.equal(remaining.length, 2);
    let res = await call(ALICE, "POST", "/me/drawing-moves", { ids: [remaining[0], loose.id], workspaceId: null });
    assert.deepEqual(res.body.moved, [loose.id]);
    assert.equal(res.body.failed[0].id, remaining[0]);
    assert.equal((await call(ALICE, "PUT", `/me/drawings/${remaining[0]}/workspace`, { workspaceId: other.id })).status, 409);
    assert.equal((await call(ALICE, "PUT", `/me/drawings/${loose.id}/workspace`, { workspaceId: ws.id })).status, 409);
    assert.equal((await newDrawing(call, ALICE, "late", ws.id)).status, 409);
    assert.equal((await call(ALICE, "PATCH", `/me/workspaces/${ws.id}`, { name: "Renamed" })).status, 409);
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=unassign`)).status, 409);
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}`)).status, 409);

    // A same-mode retry finishes the job.
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 204);
    wsList = await workspaceList(call, ALICE);
    assert.deepEqual(wsList.map((w) => w.id), [other.id]);
    assert.deepEqual((await drawingList(call, ALICE)).map((d) => d.id), [loose.id]);
    assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 404);
  }, { store });
});

test("workspaces: create-in-workspace leaves no drawing behind when assignment fails", async () => {
  const inner = createMemoryStore();
  let failIndexWrites = false;
  let failDrawingDeletes = false;
  const store = {
    ...inner,
    async put(name, data, opts) {
      if (failIndexWrites && name.endsWith("/workspaces.json")) throw new Error("simulated outage");
      return inner.put(name, data, opts);
    },
    async delete(name) {
      if (failDrawingDeletes) throw new Error("simulated outage");
      return inner.delete(name);
    },
  };
  await withServer(async (call) => {
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Alpha" })).body;
    failIndexWrites = true;
    let res = await newDrawing(call, ALICE, "lost", ws.id);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "2");
    assert.deepEqual(await drawingList(call, ALICE), []);
    // If even the compensating delete fails, the drawing is left in
    // Personal (logged), and the client still gets a retryable error.
    failDrawingDeletes = true;
    res = await newDrawing(call, ALICE, "stranded", ws.id);
    assert.equal(res.status, 503);
    failIndexWrites = false;
    failDrawingDeletes = false;
    assert.deepEqual((await drawingList(call, ALICE)).map((d) => [d.name, d.workspaceId]), [["stranded", null]]);
  }, { store });
});

test("workspaces: a drawing delete is serialised with an in-flight move", async () => {
  const inner = createMemoryStore();
  const events = [];
  let gate = null;
  const store = {
    ...inner,
    async list(prefix) {
      if (gate && prefix.endsWith("/drawings/")) {
        const wait = gate;
        gate = null;
        events.push("move:listed");
        await wait;
      }
      return inner.list(prefix);
    },
    async put(name, data, opts) {
      if (name.endsWith("/workspaces.json")) events.push("index:write");
      return inner.put(name, data, opts);
    },
    async delete(name) {
      if (name.includes("/drawings/")) events.push("drawing:delete");
      return inner.delete(name);
    },
  };
  await withServer(async (call) => {
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Alpha" })).body;
    const d = (await newDrawing(call, ALICE, "racy")).body;
    events.length = 0;
    let release;
    gate = new Promise((r) => (release = r));
    const move = call(ALICE, "PUT", `/me/drawings/${d.id}/workspace`, { workspaceId: ws.id });
    while (!events.includes("move:listed")) await new Promise((r) => setTimeout(r, 5));
    const del = call(ALICE, "DELETE", `/me/drawings/${d.id}`);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(events, ["move:listed"], "the delete waits for the move's lock");
    release();
    assert.equal((await move).status, 200);
    assert.equal((await del).status, 204);
    assert.deepEqual(events, ["move:listed", "index:write", "drawing:delete", "index:write"]);
    const index = JSON.parse((await streamToBuffer((await inner.openRead(`users/${ALICE}/workspaces.json`)).stream)).toString());
    assert.deepEqual(index.assignments, {}, "no stale assignment is left");
  }, { store });
});

test("workspaces: concurrent writes don't lose updates", async () => {
  await withServer(async (call) => {
    const created = await Promise.all(
      Array.from({ length: 10 }, (_, i) => call(ALICE, "POST", "/me/workspaces", { name: `ws ${i}` })),
    );
    assert.ok(created.every((r) => r.status === 201));
    assert.equal((await workspaceList(call, ALICE)).length, 10);
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push((await newDrawing(call, ALICE, `d${i}`)).body.id);
    const moves = await Promise.all(
      ids.map((id, i) => call(ALICE, "PUT", `/me/drawings/${id}/workspace`, { workspaceId: created[i].body.id })),
    );
    assert.ok(moves.every((r) => r.status === 200));
    const byId = Object.fromEntries((await drawingList(call, ALICE)).map((d) => [d.id, d.workspaceId]));
    ids.forEach((id, i) => assert.equal(byId[id], created[i].body.id));
  });
});

test("workspaces: index writes retry when another writer changed it (ETag CAS)", async () => {
  const inner = createMemoryStore();
  let interfere = 0;
  const store = {
    ...inner,
    async put(name, data, opts) {
      if (interfere > 0 && name.endsWith("/workspaces.json")) {
        interfere--;
        // Another process adds a workspace between our read and our write.
        const current = JSON.parse((await streamToBuffer((await inner.openRead(name)).stream)).toString());
        current.workspaces.push({ id: `outside${interfere}`, name: `Outside ${interfere}`, createdAt: new Date().toISOString() });
        await inner.put(name, Buffer.from(JSON.stringify(current)));
      }
      return inner.put(name, data, opts);
    },
  };
  await withServer(async (call) => {
    await call(ALICE, "POST", "/me/workspaces", { name: "First" });
    interfere = 2;
    assert.equal((await call(ALICE, "POST", "/me/workspaces", { name: "Second" })).status, 201);
    const names = (await workspaceList(call, ALICE)).map((w) => w.name).sort();
    assert.deepEqual(names, ["First", "Outside 0", "Outside 1", "Second"]);
    interfere = 100;
    const res = await call(ALICE, "POST", "/me/workspaces", { name: "Third" });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "2");
  }, { store });
});

test("workspaces: users are isolated from each other", async () => {
  await withServer(async (call) => {
    const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "Secret" })).body;
    const drawing = (await newDrawing(call, ALICE, "mine", ws.id)).body;
    const bobDrawing = (await newDrawing(call, BOB, "bob's")).body;

    assert.deepEqual(await workspaceList(call, BOB), []);
    assert.equal((await call(BOB, "PATCH", `/me/workspaces/${ws.id}`, { name: "Hacked" })).status, 404);
    assert.equal((await call(BOB, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 404);
    assert.equal((await call(BOB, "PUT", `/me/drawings/${bobDrawing.id}/workspace`, { workspaceId: ws.id })).status, 404);
    assert.equal((await newDrawing(call, BOB, "sneaky", ws.id)).status, 404);
    assert.equal((await call(BOB, "PUT", `/me/drawings/${drawing.id}/workspace`, { workspaceId: null })).status, 404);
    const res = await call(BOB, "POST", "/me/drawing-moves", { ids: [drawing.id], workspaceId: null });
    assert.deepEqual(res.body.moved, []);
    // BOB can use the same name.
    assert.equal((await call(BOB, "POST", "/me/workspaces", { name: "Secret" })).status, 201);

    assert.deepEqual((await workspaceList(call, ALICE)).map((w) => w.name), ["Secret"]);
    assert.deepEqual((await drawingList(call, ALICE)).map((d) => d.workspaceId), [ws.id]);
    assert.equal((await drawingList(call, BOB))[0].workspaceId, null);
    assert.equal((await call(null, "GET", "/me/workspaces")).status, 401);
  });
});

test("non-API path is 404, root is up", async () => {
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

// --- collaboration relay ----------------------------------------------------

function connect() {
  const socket = ioClient(base, { transports: ["websocket"], forceNew: true });
  const initRoom = once(socket, "init-room");
  return { socket, initRoom };
}

function once(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (...args) => {
      clearTimeout(t);
      resolve(args);
    });
  });
}

test("collab: join, first-in-room, new-user, broadcast, user change on leave", async () => {
  const a = connect();
  await a.initRoom;
  const aFirst = once(a.socket, "first-in-room");
  a.socket.emit("join-room", "room-1");
  await aFirst;

  const b = connect();
  await b.initRoom;
  const aNewUser = once(a.socket, "new-user");
  const bUsers = once(b.socket, "room-user-change");
  b.socket.emit("join-room", "room-1");
  const [newUserId] = await aNewUser;
  assert.equal(newUserId, b.socket.id);
  const [users] = await bUsers;
  assert.deepEqual(new Set(users), new Set([a.socket.id, b.socket.id]));

  const bMsg = once(b.socket, "client-broadcast");
  a.socket.emit("server-broadcast", "room-1", bytes(1, 2).buffer, bytes(3));
  const [data, iv] = await bMsg;
  assert.deepEqual(new Uint8Array(data), bytes(1, 2));
  assert.deepEqual(new Uint8Array(iv), bytes(3));

  // A socket that hasn't joined a room cannot inject into it.
  const c = connect();
  await c.initRoom;
  let leaked = false;
  b.socket.once("client-broadcast", () => (leaked = true));
  c.socket.emit("server-broadcast", "room-1", bytes(6).buffer, bytes(6));
  // Invalid room ids are ignored (no first-in-room / room-user-change).
  let joinedBad = false;
  c.socket.once("room-user-change", () => (joinedBad = true));
  c.socket.emit("join-room", "../../bad room");
  c.socket.emit("join-room", "x".repeat(200));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(leaked, false);
  assert.equal(joinedBad, false);

  const aUsers = once(a.socket, "room-user-change");
  b.socket.disconnect();
  const [remaining] = await aUsers;
  assert.deepEqual(remaining, [a.socket.id]);

  a.socket.disconnect();
  c.socket.disconnect();
});

test("collab: follow / unfollow notifications", async () => {
  const a = connect();
  const b = connect();
  await Promise.all([a.initRoom, b.initRoom]);

  let change = once(a.socket, "user-follow-room-change");
  b.socket.emit("user-follow", { userToFollow: { socketId: a.socket.id, username: "a" }, action: "FOLLOW" });
  assert.deepEqual((await change)[0], [b.socket.id]);

  change = once(a.socket, "user-follow-room-change");
  b.socket.emit("user-follow", { userToFollow: { socketId: a.socket.id, username: "a" }, action: "UNFOLLOW" });
  assert.deepEqual((await change)[0], []);

  b.socket.emit("user-follow", { userToFollow: { socketId: a.socket.id, username: "a" }, action: "FOLLOW" });
  await new Promise((r) => setTimeout(r, 100));
  const unfollow = once(a.socket, "broadcast-unfollow");
  b.socket.disconnect();
  await unfollow;

  a.socket.disconnect();
});

// --- per-user drawing thumbnails --------------------------------------------

const makePng = (width = 16, height = 10, extra = 0) => {
  const buf = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
};

const makeWebp = (chunk = "VP8 ", width = 32, height = 20, overrideRiffSize) => {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(overrideRiffSize ?? buf.length - 8, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write(chunk, 12, "ascii");
  if (chunk === "VP8L") {
    buf.writeUInt32LE(5, 16); // chunkSize
    buf[20] = 0x2f; // lossless signature
    const w = Math.max(0, width - 1) & 0x3fff;
    const h = Math.max(0, height - 1) & 0x3fff;
    buf.writeUInt32LE((w | (h << 14)) >>> 0, 21);
  } else if (chunk === "VP8X") {
    buf.writeUInt32LE(10, 16); // chunkSize
    buf.writeUIntLE(Math.max(0, width - 1), 24, 3);
    buf.writeUIntLE(Math.max(0, height - 1), 27, 3);
  } else {
    // Lossy VP8 keyframe
    buf.writeUInt32LE(10, 16); // chunkSize
    buf[20] = 0x00; // keyframe flag (bit 0 = 0)
    buf[23] = 0x9d;
    buf[24] = 0x01;
    buf[25] = 0x2a;
    buf.writeUInt16LE(width & 0x3fff, 26);
    buf.writeUInt16LE(height & 0x3fff, 28);
  }
  return buf;
};

test("thumbnails: PNG/WebP upload, security headers, ETag/304, isolation, and exclusion", async () => {
  await withServer(async (call, rawFetch) => {
    const d = (await newDrawing(call, ALICE, "Diagram")).body;
    const png = makePng(32, 20);
    const webp = makeWebp("VP8L", 32, 20);

    // Missing thumbnail -> 404 (with or without If-None-Match).
    assert.equal((await call(ALICE, "GET", `/me/drawings/${d.id}/thumbnail`)).status, 404);
    assert.equal(
      (await call(ALICE, "GET", `/me/drawings/${d.id}/thumbnail`, undefined, { "if-none-match": '"0x1"' })).status,
      404,
    );

    // PUT PNG (with octet-stream content type and trailing slash).
    const putPng = await rawFetch(`/me/drawings/${d.id}/thumbnail/`, {
      method: "PUT",
      headers: as(ALICE, { "content-type": "application/octet-stream" }),
      body: png,
    });
    assert.equal(putPng.status, 200);
    const pngMeta = await putPng.json();
    assert.equal(pngMeta.contentType, "image/png");
    assert.equal(pngMeta.size, png.length);
    assert.ok(pngMeta.etag);
    assert.equal(putPng.headers.get("etag"), pngMeta.etag);

    // GET PNG checks exact bytes + security headers.
    const getPng = await rawFetch(`/me/drawings/${d.id}/thumbnail`, { headers: as(ALICE) });
    assert.equal(getPng.status, 200);
    assert.equal(getPng.headers.get("content-type"), "image/png");
    assert.equal(getPng.headers.get("x-content-type-options"), "nosniff");
    assert.equal(getPng.headers.get("cache-control"), "private, max-age=300");
    assert.equal(getPng.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(getPng.headers.get("etag"), pngMeta.etag);
    assert.deepEqual(Buffer.from(await getPng.arrayBuffer()), png);

    // Conditional 304 checks: exact, weak, comma list, *.
    for (const inm of [pngMeta.etag, `W/${pngMeta.etag}`, `"other", ${pngMeta.etag}`, "*"]) {
      const r304 = await rawFetch(`/me/drawings/${d.id}/thumbnail`, {
        headers: as(ALICE, { "if-none-match": inm }),
      });
      assert.equal(r304.status, 304, `expected 304 for If-None-Match: ${inm}`);
      assert.equal((await r304.arrayBuffer()).byteLength, 0);
      assert.equal(r304.headers.get("etag"), pngMeta.etag);
      assert.equal(r304.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r304.headers.get("cache-control"), "private, max-age=300");
      assert.equal(r304.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    }
    // Non-matching or blank If-None-Match -> 200.
    for (const inm of ['"0xNOPE"', "   ", " , "]) {
      const r200 = await rawFetch(`/me/drawings/${d.id}/thumbnail`, {
        headers: as(ALICE, { "if-none-match": inm }),
      });
      assert.equal(r200.status, 200, `expected 200 for If-None-Match: ${JSON.stringify(inm)}`);
    }

    // Replace with WebP (VP8L, mixed-case Content-Type with parameter). Also verify VP8 and VP8X.
    const putWebp = await rawFetch(`/me/drawings/${d.id}/thumbnail`, {
      method: "PUT",
      headers: as(ALICE, { "content-type": "Image/WebP; charset=binary" }),
      body: webp,
    });
    assert.equal(putWebp.status, 200);
    assert.equal((await putWebp.json()).contentType, "image/webp");
    const getWebp = await rawFetch(`/me/drawings/${d.id}/thumbnail`, { headers: as(ALICE) });
    assert.equal(getWebp.status, 200);
    assert.equal(getWebp.headers.get("content-type"), "image/webp");
    assert.deepEqual(Buffer.from(await getWebp.arrayBuffer()), webp);
    for (const chunk of ["VP8 ", "VP8X"]) {
      const ok = await rawFetch(`/me/drawings/${d.id}/thumbnail`, {
        method: "PUT",
        headers: as(ALICE, { "content-type": "image/webp" }),
        body: makeWebp(chunk, 48, 32),
      });
      assert.equal(ok.status, 200, `expected 200 for WebP ${chunk}`);
    }

    // Cross-user isolation & unauthenticated rejection.
    assert.equal((await call(BOB, "GET", `/me/drawings/${d.id}/thumbnail`)).status, 404);
    const bobPut = await rawFetch(`/me/drawings/${d.id}/thumbnail`, {
      method: "PUT",
      headers: as(BOB, { "content-type": "image/png" }),
      body: png,
    });
    assert.equal(bobPut.status, 404);
    assert.equal((await call(null, "GET", `/me/drawings/${d.id}/thumbnail`)).status, 401);

    // Never leaks into /me/drawings or /me/trash.
    const list = await drawingList(call, ALICE);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, d.id);
    assert.equal("thumbnail" in list[0], false);
    assert.deepEqual((await call(ALICE, "GET", "/me/trash")).body.drawings, []);
  });
});

test("thumbnails: validation (magic bytes, dimensions, content-type mismatch, size limit, parent check, MIME downgrade)", async () => {
  const store = createMemoryStore();
  await withServer(
    async (call) => {
      const d = (await newDrawing(call, ALICE, "Validated")).body;

      // Missing parent drawing -> 404.
      assert.equal(
        (await call(ALICE, "PUT", "/me/drawings/nonexistent/thumbnail", makePng(), { "content-type": "image/png" }))
          .status,
        404,
      );

      // Invalid Content-Type rejected before reading body or hitting parent existence.
      assert.equal(
        (await call(ALICE, "PUT", "/me/drawings/nonexistent/thumbnail", "<svg></svg>", { "content-type": "image/svg+xml" }))
          .status,
        400,
      );

      // Invalid magic bytes / truncated / bad dimensions / bogus RIFF size -> 400.
      const badPngIhdr = makePng(10, 10);
      badPngIhdr.writeUInt32BE(12, 8);
      const badVp8Sig = makeWebp("VP8 ", 16, 16);
      badVp8Sig[23] = 0x00;
      const badVp8Inter = makeWebp("VP8 ", 16, 16);
      badVp8Inter[20] = 0x01; // non-keyframe
      const badVp8lSig = makeWebp("VP8L", 16, 16);
      badVp8lSig[20] = 0x00;
      const invalidPayloads = [
        Buffer.alloc(0),
        Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
        Buffer.from("<html><body>hi</body></html>"),
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), // JPEG
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), // truncated PNG
        badPngIhdr,
        makePng(0, 10),
        makePng(10, 5000),
        Buffer.from("RIFF\x0c\x00\x00\x00WEBPVP8 "), // truncated WebP (<20)
        makeWebp("VP8 ", 32, 20, 9999), // RIFF size exceeds buffer length
        makeWebp("VP8 ", 32, 20, 8), // RIFF size < 12
        badVp8Sig,
        badVp8Inter,
        makeWebp("VP8 ", 0, 20),
        makeWebp("VP8 ", 5000, 20),
        badVp8lSig,
        makeWebp("VP8L", 5000, 20),
        makeWebp("VP8X", 5000, 20),
        makeWebp("VP8X", 20, 5000),
      ];
      for (const payload of invalidPayloads) {
        const res = await call(ALICE, "PUT", `/me/drawings/${d.id}/thumbnail`, payload, {
          "content-type": "application/octet-stream",
        });
        assert.equal(res.status, 400, `expected 400 for payload length ${payload.length}`);
      }

      // Declared Content-Type mismatch -> 400.
      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${d.id}/thumbnail`, makeWebp(), { "content-type": "image/png" }))
          .status,
        400,
      );
      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${d.id}/thumbnail`, makePng(), { "content-type": "image/webp" }))
          .status,
        400,
      );

      // Oversized payload (> 256 KiB default, tested with 512 byte limit) -> 413.
      const tooBig = makePng(16, 16, 600);
      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${d.id}/thumbnail`, tooBig, { "content-type": "image/png" }))
          .status,
        413,
      );

      // Defense-in-depth GET MIME allowlist downgrade (never serve image/svg+xml).
      await store.put(`users/${ALICE}/thumbnails/${d.id}`, Buffer.from("<svg/>"), {
        contentType: "image/svg+xml",
      });
      const downgraded = await call(ALICE, "GET", `/me/drawings/${d.id}/thumbnail`);
      assert.equal(downgraded.status, 200);
      assert.equal(downgraded.headers.get("content-type"), "application/octet-stream");
      assert.equal(downgraded.headers.get("x-content-type-options"), "nosniff");
    },
    { store, thumbnailLimitBytes: 512 },
  );
});

test("thumbnails: duplicate copies, restore clears stale, delete and workspace delete clean up (best-effort)", async () => {
  const inner = createMemoryStore();
  let failThumbDelete = false;
  let failThumbRead = false;
  const store = {
    ...inner,
    async delete(name) {
      if (failThumbDelete && name.includes("/thumbnails/")) throw new Error("thumb delete boom");
      return inner.delete(name);
    },
    async openRead(name) {
      if (failThumbRead && name.includes("/thumbnails/")) throw new Error("thumb read boom");
      return inner.openRead(name);
    },
  };
  await withServer(
    async (call, rawFetch) => {
      const png = makePng(24, 16);
      const d1 = (await newDrawing(call, ALICE, "Orig")).body;
      const d2 = (await call(ALICE, "PUT", `/me/drawings/${d1.id}`, scene(2), { "if-match": d1.etag })).body;
      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${d1.id}/thumbnail`, png, { "content-type": "image/png" })).status,
        200,
      );

      // Duplicate copies thumbnail.
      const dup = await call(ALICE, "POST", `/me/drawings/${d1.id}/duplicate`);
      assert.equal(dup.status, 201);
      const dupThumb = await rawFetch(`/me/drawings/${dup.body.id}/thumbnail`, { headers: as(ALICE) });
      assert.equal(dupThumb.status, 200);
      assert.equal(dupThumb.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await dupThumb.arrayBuffer()), png);

      // Fault-injected thumbnail copy error does NOT fail duplicate.
      failThumbRead = true;
      const dupFault = await call(ALICE, "POST", `/me/drawings/${d1.id}/duplicate`);
      failThumbRead = false;
      assert.equal(dupFault.status, 201);
      assert.equal((await call(ALICE, "GET", `/me/drawings/${dupFault.body.id}/thumbnail`)).status, 404);

      // Version restore removes stale thumbnail.
      const versions = (await call(ALICE, "GET", `/me/drawings/${d1.id}/versions`)).body.versions;
      const oldest = versions[versions.length - 1];
      const restored = await call(
        ALICE,
        "POST",
        `/me/drawings/${d1.id}/versions/${encodeURIComponent(oldest.versionId)}/restore`,
        undefined,
        { "if-match": d2.etag },
      );
      assert.equal(restored.status, 200);
      assert.equal((await call(ALICE, "GET", `/me/drawings/${d1.id}/thumbnail`)).status, 404);

      // Delete drawing cleans up its thumbnail; fault-injected delete error does not fail delete.
      assert.equal((await call(ALICE, "DELETE", `/me/drawings/${dup.body.id}`)).status, 204);
      assert.equal((await call(ALICE, "GET", `/me/drawings/${dup.body.id}/thumbnail`)).status, 404);

      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${d1.id}/thumbnail`, png, { "content-type": "image/png" })).status,
        200,
      );
      failThumbDelete = true;
      assert.equal((await call(ALICE, "DELETE", `/me/drawings/${d1.id}`)).status, 204);
      failThumbDelete = false;

      // Workspace delete with drawings=delete cleans up member thumbnails.
      const ws = (await call(ALICE, "POST", "/me/workspaces", { name: "WithThumbs" })).body;
      const wd = (await newDrawing(call, ALICE, "Member", ws.id)).body;
      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${wd.id}/thumbnail`, png, { "content-type": "image/png" })).status,
        200,
      );
      assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 204);
      assert.equal((await call(ALICE, "GET", `/me/drawings/${wd.id}/thumbnail`)).status, 404);

      // Fault-injected thumbnail delete error during workspace deletion does NOT fail deletion.
      const ws2 = (await call(ALICE, "POST", "/me/workspaces", { name: "FaultWs" })).body;
      const wd2 = (await newDrawing(call, ALICE, "Member2", ws2.id)).body;
      assert.equal(
        (await call(ALICE, "PUT", `/me/drawings/${wd2.id}/thumbnail`, png, { "content-type": "image/png" })).status,
        200,
      );
      failThumbDelete = true;
      assert.equal((await call(ALICE, "DELETE", `/me/workspaces/${ws2.id}?drawings=delete`)).status, 204);
      failThumbDelete = false;
    },
    { store },
  );

  // UploadBudget enforcement (503 Retry-After: 2) on PUT /thumbnail.
  const budgetStore = createMemoryStore();
  await budgetStore.put(`users/${ALICE}/drawings/budget-doc`, Buffer.from(scene(1)), {
    contentType: "application/json",
    metadata: { name: "BudgetDoc" },
  });
  await withServer(
    async (call) => {
      const r = await call(ALICE, "PUT", "/me/drawings/budget-doc/thumbnail", makePng(16, 16, 60), {
        "content-type": "image/png",
      });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "2");
    },
    { store: budgetStore, uploadBudgetBytes: 80, thumbnailLimitBytes: 512 },
  );
});
