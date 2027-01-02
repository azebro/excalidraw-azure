// Integration check against Azurite (or a real account via connection string).
// Usage: AZURE_STORAGE_CONNECTION_STRING=... node test/azurite.integration.mjs
import assert from "node:assert/strict";
import { startServer, loadConfig } from "../src/server.js";

const cs = process.env.AZURE_STORAGE_CONNECTION_STRING;
if (!cs) {
  console.log("skip: AZURE_STORAGE_CONNECTION_STRING not set");
  process.exit(0);
}

const containerName = `it${Date.now()}`;
const app = await startServer({ ...loadConfig(), port: 0, containerName }, {
  logger: { log() {}, warn: console.warn, error: console.error },
});
const base = `http://127.0.0.1:${app.port}/api/v2`;
try {
  let res = await fetch(`${base}/scenes/`, { method: "POST", body: new Uint8Array([1, 2, 3]) });
  const { id } = await res.json();
  assert.match(id, /^\d{16}$/);
  res = await fetch(`${base}/scenes/${id}`);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3]));

  assert.equal((await fetch(`${base}/rooms/nope`)).status, 404);
  await fetch(`${base}/rooms/r1`, { method: "PUT", body: new Uint8Array([7]) });
  await fetch(`${base}/rooms/r1`, { method: "PUT", body: new Uint8Array([8]) });
  res = await fetch(`${base}/rooms/r1`);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([8]));

  const big = new Uint8Array(4 * 1024 * 1024).map((_, i) => i % 251);
  await fetch(`${base}/files/rooms/r1/img1`, { method: "PUT", body: big });
  res = await fetch(`${base}/files/rooms/r1/img1`);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), big);
  assert.equal((await fetch(`${base}/files/rooms/r1/img1/timestamp`, { method: "PATCH" })).status, 200);
  assert.equal((await fetch(`${base}/files/rooms/r1/none/timestamp`, { method: "PATCH" })).status, 404);

  // Conditional create must refuse to overwrite (exercises the 409/412 path).
  const { createAzureBlobStore, streamToBuffer } = await import("../src/blobStore.js");
  const store = createAzureBlobStore({ connectionString: cs, containerName });
  assert.equal(typeof (await store.put("scenes/dup", Buffer.from([1]), { ifNotExists: true })), "string");
  assert.equal(await store.put("scenes/dup", Buffer.from([2]), { ifNotExists: true }), false);
  const dup = await store.openRead("scenes/dup");
  assert.equal(dup.length, 1);
  assert.deepEqual(await streamToBuffer(dup.stream), Buffer.from([1]));
  assert.equal(await store.openRead("scenes/missing"), null);
  await store.ping();
  assert.equal((await fetch(`${base}/health`)).status, 200);

  // Per-user drawings: metadata, list, If-Match and delete against real Blob semantics.
  const who = { "x-ms-client-principal-id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" };
  const sceneJson = (n) => JSON.stringify({ type: "excalidraw", elements: [{ id: `e${n}` }] });
  res = await fetch(`${base}/me/drawings?name=${encodeURIComponent("Zażółć ✏️")}`, { method: "POST", headers: who, body: sceneJson(1) });
  assert.equal(res.status, 201);
  const d = await res.json();
  const list = (await (await fetch(`${base}/me/drawings`, { headers: who })).json()).drawings;
  assert.deepEqual(list.map((x) => [x.id, x.name]), [[d.id, "Zażółć ✏️"]]);
  const dUrl = `${base}/me/drawings/${d.id}`;
  res = await fetch(dUrl, { method: "PUT", headers: { ...who, "if-match": d.etag }, body: sceneJson(2) });
  assert.equal(res.status, 200);
  const d2 = await res.json();
  res = await fetch(dUrl, { method: "PUT", headers: { ...who, "if-match": d.etag }, body: sceneJson(3) });
  assert.equal(res.status, 412);
  res = await fetch(dUrl, { method: "PATCH", headers: { ...who, "if-match": d2.etag }, body: JSON.stringify({ name: "Renamed" }) });
  assert.equal((await res.json()).name, "Renamed");
  res = await fetch(dUrl, { headers: who });
  assert.equal(await res.text(), sceneJson(2));
  assert.equal(decodeURIComponent(res.headers.get("x-drawing-name")), "Renamed");
  assert.equal((await fetch(dUrl, { headers: who })).status, 200);
  assert.equal((await fetch(dUrl, { method: "DELETE", headers: who })).status, 204);
  assert.equal((await fetch(dUrl, { method: "PUT", headers: { ...who, "if-match": d2.etag }, body: sceneJson(4) })).status, 404);
  assert.equal(await store.delete(`users/x/drawings/${d.id}`), false);

  // Blob versioning + trash restore against Azurite (--accountConfigAsJson '{"isBlobVersioningEnabled":true}').
  const vCreate = await fetch(`${base}/me/drawings?name=${encodeURIComponent("Versioned ✏️")}`, {
    method: "POST",
    headers: who,
    body: sceneJson(10),
  });
  assert.equal(vCreate.status, 201);
  const vd1 = await vCreate.json();
  const vUrl = `${base}/me/drawings/${vd1.id}`;
  const vd2 = await (
    await fetch(vUrl, { method: "PUT", headers: { ...who, "if-match": vd1.etag }, body: sceneJson(11) })
  ).json();
  const vd3 = await (
    await fetch(vUrl, { method: "PUT", headers: { ...who, "if-match": vd2.etag }, body: sceneJson(12) })
  ).json();
  const versionsRes = await fetch(`${vUrl}/versions`, { headers: who });
  assert.equal(versionsRes.status, 200);
  const { versions } = await versionsRes.json();
  assert.ok(versions.length >= 3, `expected >=3 versions, got ${versions.length}`);
  assert.equal(versions[0].isCurrentVersion, true);
  const oldest = versions[versions.length - 1];
  const oldBodyRes = await fetch(`${vUrl}/versions/${encodeURIComponent(oldest.versionId)}`, { headers: who });
  assert.equal(oldBodyRes.status, 200);
  assert.equal(await oldBodyRes.text(), sceneJson(10));
  // Stale ETag -> 412; valid ETag -> 200 creating a new current version.
  assert.equal(
    (
      await fetch(`${vUrl}/versions/${encodeURIComponent(oldest.versionId)}/restore`, {
        method: "POST",
        headers: { ...who, "if-match": vd1.etag },
      })
    ).status,
    412,
  );
  const vRestored = await fetch(`${vUrl}/versions/${encodeURIComponent(oldest.versionId)}/restore`, {
    method: "POST",
    headers: { ...who, "if-match": vd3.etag },
  });
  assert.equal(vRestored.status, 200);
  assert.equal(await (await fetch(vUrl, { headers: who })).text(), sceneJson(10));
  const versionsAfter = (await (await fetch(`${vUrl}/versions`, { headers: who })).json()).versions;
  assert.equal(versionsAfter.length, versions.length + 1);
  // Delete -> appears in Trash with deletedAt: null -> restore -> 200 -> duplicate restore 409.
  assert.equal((await fetch(vUrl, { method: "DELETE", headers: who })).status, 204);
  const trash = (await (await fetch(`${base}/me/trash`, { headers: who })).json()).drawings;
  const trashed = trash.find((x) => x.id === vd1.id);
  assert.ok(trashed, "deleted drawing must appear in /me/trash");
  assert.equal(trashed.deletedAt, null);
  const tRestore = await fetch(`${base}/me/trash/${vd1.id}/restore`, { method: "POST", headers: who });
  assert.equal(tRestore.status, 200);
  assert.equal(await (await fetch(vUrl, { headers: who })).text(), sceneJson(10));
  assert.equal((await fetch(`${base}/me/trash/${vd1.id}/restore`, { method: "POST", headers: who })).status, 409);
  assert.equal((await fetch(vUrl, { method: "DELETE", headers: who })).status, 204);

  // Workspaces: the index blob's first write (If-None-Match: *) and later
  // If-Match writes, and moves that leave the drawing's ETag untouched.
  const call = async (method, path, body) => {
    const r = await fetch(`${base}${path}`, { method, headers: who, body: body && JSON.stringify(body) });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  };
  res = await call("POST", "/me/workspaces", { name: "Projekt Zażółć" });
  assert.equal(res.status, 201);
  const ws = res.body;
  assert.equal((await call("POST", "/me/workspaces", { name: "projekt zażółć" })).status, 409);
  const wsDrawing = await (await fetch(`${base}/me/drawings?name=a&workspaceId=${ws.id}`, { method: "POST", headers: who, body: sceneJson(5) })).json();
  assert.equal(wsDrawing.workspaceId, ws.id);
  const plain = await (await fetch(`${base}/me/drawings?name=b`, { method: "POST", headers: who, body: sceneJson(6) })).json();
  res = await call("POST", "/me/drawing-moves", { ids: [plain.id, "missing"], workspaceId: ws.id });
  assert.deepEqual(res.body.moved, [plain.id]);
  const listed = (await call("GET", "/me/drawings")).body.drawings;
  assert.ok(listed.every((x) => x.workspaceId === ws.id));
  const unquote = (etag) => etag.replace(/"/g, "");
  assert.equal(unquote(listed.find((x) => x.id === plain.id).etag), unquote(plain.etag), "a move must not change the drawing's ETag");
  assert.equal((await call("PATCH", `/me/workspaces/${ws.id}`, { name: "Renamed" })).body.name, "Renamed");
  assert.equal((await call("DELETE", `/me/workspaces/${ws.id}`)).status, 409);
  assert.equal((await call("DELETE", `/me/workspaces/${ws.id}?drawings=delete`)).status, 204);
  assert.deepEqual((await call("GET", "/me/drawings")).body.drawings, []);
  assert.deepEqual((await call("GET", "/me/workspaces")).body.workspaces, []);

  // Per-user shape library: GET 404 -> If-None-Match: * -> 412 race -> If-Match -> empty -> no drawings/trash leak.
  const libBody = (items) => JSON.stringify({ type: "excalidrawlib", version: 2, libraryItems: items });
  const sampleItem = { id: "az-lib-1", status: "published", elements: [{ id: "e1", type: "rectangle" }] };
  assert.equal((await fetch(`${base}/me/library`, { headers: who })).status, 404);
  const libCreate = await fetch(`${base}/me/library`, {
    method: "PUT",
    headers: { ...who, "if-none-match": "*" },
    body: libBody([sampleItem]),
  });
  assert.equal(libCreate.status, 200);
  const lib1 = await libCreate.json();
  assert.equal(
    (await fetch(`${base}/me/library`, { method: "PUT", headers: { ...who, "if-none-match": "*" }, body: libBody([]) })).status,
    412,
  );
  const libGet = await fetch(`${base}/me/library`, { headers: who });
  assert.equal(libGet.status, 200);
  assert.equal(unquote(libGet.headers.get("etag")), unquote(lib1.etag));
  assert.deepEqual(await libGet.json(), JSON.parse(libBody([sampleItem])));
  assert.equal(
    (await fetch(`${base}/me/library`, { method: "PUT", headers: { ...who, "if-match": '"0xSTALE"' }, body: libBody([]) })).status,
    412,
  );
  const libEmpty = await fetch(`${base}/me/library`, {
    method: "PUT",
    headers: { ...who, "if-match": lib1.etag },
    body: libBody([]),
  });
  assert.equal(libEmpty.status, 200);
  assert.deepEqual((await (await fetch(`${base}/me/library`, { headers: who })).json()).libraryItems, []);
  assert.deepEqual((await call("GET", "/me/drawings")).body.drawings, []);
  const trashIds = (await call("GET", "/me/trash")).body.drawings.map((x) => x.id);
  assert.ok(!trashIds.includes("library.json"), "library.json must never appear in /me/trash");

  // Per-drawing raster thumbnails: 404 -> PUT PNG -> GET + headers -> 304 -> duplicate copies -> delete cleans up.
  const thumbPng = Buffer.alloc(41);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(thumbPng, 0);
  thumbPng.writeUInt32BE(13, 8);
  thumbPng.write("IHDR", 12, "ascii");
  thumbPng.writeUInt32BE(32, 16);
  thumbPng.writeUInt32BE(20, 20);
  const td = await (
    await fetch(`${base}/me/drawings?name=ThumbDoc`, { method: "POST", headers: who, body: sceneJson(42) })
  ).json();
  assert.equal((await fetch(`${base}/me/drawings/${td.id}/thumbnail`, { headers: who })).status, 404);
  const putThumb = await fetch(`${base}/me/drawings/${td.id}/thumbnail`, {
    method: "PUT",
    headers: { ...who, "content-type": "image/png" },
    body: thumbPng,
  });
  assert.equal(putThumb.status, 200);
  const thumbMeta = await putThumb.json();
  const getThumb = await fetch(`${base}/me/drawings/${td.id}/thumbnail`, { headers: who });
  assert.equal(getThumb.status, 200);
  assert.equal(getThumb.headers.get("content-type"), "image/png");
  assert.equal(getThumb.headers.get("x-content-type-options"), "nosniff");
  assert.equal(getThumb.headers.get("cache-control"), "private, max-age=300");
  assert.equal(getThumb.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.deepEqual(Buffer.from(await getThumb.arrayBuffer()), thumbPng);
  const r304 = await fetch(`${base}/me/drawings/${td.id}/thumbnail`, {
    headers: { ...who, "if-none-match": thumbMeta.etag },
  });
  assert.equal(r304.status, 304);
  const dupThumbDoc = await (
    await fetch(`${base}/me/drawings/${td.id}/duplicate`, { method: "POST", headers: who })
  ).json();
  const getDupThumb = await fetch(`${base}/me/drawings/${dupThumbDoc.id}/thumbnail`, { headers: who });
  assert.equal(getDupThumb.status, 200);
  assert.deepEqual(Buffer.from(await getDupThumb.arrayBuffer()), thumbPng);
  assert.equal((await fetch(`${base}/me/drawings/${td.id}`, { method: "DELETE", headers: who })).status, 204);
  assert.equal((await fetch(`${base}/me/drawings/${dupThumbDoc.id}`, { method: "DELETE", headers: who })).status, 204);
  assert.equal((await fetch(`${base}/me/drawings/${td.id}/thumbnail`, { headers: who })).status, 404);
  assert.equal((await fetch(`${base}/me/drawings/${dupThumbDoc.id}/thumbnail`, { headers: who })).status, 404);
  assert.deepEqual((await call("GET", "/me/drawings")).body.drawings, []);
  const finalTrash = (await call("GET", "/me/trash")).body.drawings.map((x) => x.id);
  assert.ok(!finalTrash.some((id) => id.includes("thumbnail")), "thumbnails must never appear in /me/trash");

  // Per-user editor preferences: GET 404 -> If-None-Match: * -> 412 race -> GET + ETag -> stale If-Match 412 -> valid update.
  assert.equal((await fetch(`${base}/me/preferences`, { headers: who })).status, 404);
  const prefCreate = await fetch(`${base}/me/preferences`, {
    method: "PUT",
    headers: { ...who, "if-none-match": "*", "content-type": "application/json" },
    body: JSON.stringify({ themeMode: "dark", gridModeEnabled: true, defaultElementStyles: { strokeColor: "#1971c2" } }),
  });
  assert.equal(prefCreate.status, 200);
  const pref1 = await prefCreate.json();
  assert.equal(
    (
      await fetch(`${base}/me/preferences`, {
        method: "PUT",
        headers: { ...who, "if-none-match": "*", "content-type": "application/json" },
        body: JSON.stringify({ themeMode: "light" }),
      })
    ).status,
    412,
  );
  const prefGet = await fetch(`${base}/me/preferences`, { headers: who });
  assert.equal(prefGet.status, 200);
  assert.equal(unquote(prefGet.headers.get("etag")), unquote(pref1.etag));
  assert.deepEqual(await prefGet.json(), {
    version: 1,
    themeMode: "dark",
    gridModeEnabled: true,
    defaultElementStyles: { strokeColor: "#1971c2" },
  });
  assert.equal(
    (
      await fetch(`${base}/me/preferences`, {
        method: "PUT",
        headers: { ...who, "if-match": '"0xSTALE"', "content-type": "application/json" },
        body: JSON.stringify({ themeMode: "system" }),
      })
    ).status,
    412,
  );
  const prefUpdate = await fetch(`${base}/me/preferences`, {
    method: "PUT",
    headers: { ...who, "if-match": pref1.etag, "content-type": "application/json" },
    body: JSON.stringify({ themeMode: "system", gridModeEnabled: false }),
  });
  assert.equal(prefUpdate.status, 200);
  assert.deepEqual((await (await fetch(`${base}/me/preferences`, { headers: who })).json()), {
    version: 1,
    themeMode: "system",
    gridModeEnabled: false,
  });
  assert.deepEqual((await call("GET", "/me/drawings")).body.drawings, []);
  const prefTrash = (await call("GET", "/me/trash")).body.drawings.map((x) => x.id);
  assert.ok(!prefTrash.includes("preferences.json"), "preferences.json must never appear in /me/trash");
  console.log("azurite integration: OK");
} finally {
  await app.close();
}
