import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { io as ioClient } from "socket.io-client";
import http from "node:http";
import { Readable } from "node:stream";
import { startServer, loadConfig } from "../src/server.js";
import { createApiHandler, UploadBudget } from "../src/api.js";
import { createMemoryStore, streamToBuffer } from "../src/blobStore.js";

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
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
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
    await fn(call);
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
