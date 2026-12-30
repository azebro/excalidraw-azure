// E2E for "My drawings" (per-user cloud library + autosave).
// Needs the local stack from e2e.mjs, with the backend started with
// DEV_USER_ID=<any-guid> (stands in for the Easy Auth identity header).
import assert from "node:assert/strict";
import { launchBrowser } from "./browser.mjs";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:8099";
const browser = await launchBrowser();
// Fail instead of hanging forever (e.g. on an unexpected browser dialog).
const watchdog = setTimeout(() => {
  console.error("E2E watchdog: no completion after 10 minutes");
  process.exit(2);
}, 10 * 60 * 1000);
watchdog.unref();
const step = (name) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${name}`);
const api = [];
const errors = [];
const results = {};

const expectEls = (p, n) => p.waitForFunction((n) => {
  const raw = localStorage.getItem("excalidraw");
  return raw && JSON.parse(raw).filter((e) => !e.isDeleted).length === n;
}, n, { timeout: 10000 });
const trigger = (p) => p.getByTestId("cloud-drawings-trigger");
const triggerText = async (p) => (await trigger(p).innerText()).replace(/\s+/g, " ").trim();
const waitForTrigger = (p, re, timeout = 15000) =>
  p.waitForFunction(
    (src) => new RegExp(src).test(document.querySelector('[data-testid="cloud-drawings-trigger"]')?.textContent ?? ""),
    re.source,
    { timeout },
  );
const listDrawings = (p) => p.evaluate(async () => (await (await fetch("/api/v2/me/drawings")).json()).drawings);
const meApi = (p, method, path, body) =>
  p.evaluate(async ([method, path, body]) => {
    const res = await fetch(`/api/v2/me${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  }, [method, path, body ?? null]);
const listWorkspaces = async (p) => (await meApi(p, "GET", "/workspaces")).body.workspaces;
const createDrawingVia = (p, name, workspaceId, elements = []) =>
  p.evaluate(async ([name, workspaceId, elements]) => {
    const qs = `?name=${encodeURIComponent(name)}${workspaceId ? `&workspaceId=${workspaceId}` : ""}`;
    const res = await fetch(`/api/v2/me/drawings${qs}`, { method: "POST", body: JSON.stringify({ type: "excalidraw", elements }) });
    return res.json();
  }, [name, workspaceId ?? null, elements]);
const storedElementCount = (p, id) => p.evaluate(async (id) => {
  const scene = await (await fetch(`/api/v2/me/drawings/${id}`)).json();
  return scene.elements.filter((e) => !e.isDeleted).length;
}, id);

async function newPage(who) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  p.on("response", (r) => {
    if (r.url().includes("/api/v2/me")) api.push(`${who} ${r.request().method()} ${new URL(r.url()).pathname.replace(/drawings\/[\w-]+/, "drawings/<id>")} ${r.status()}`);
  });
  p.on("pageerror", (e) => errors.push(`${who}: ${e.message}`));
  await p.goto(BASE + "/");
  await p.waitForSelector("canvas", { timeout: 20000 });
  await p.waitForTimeout(1500);
  return p;
}

async function draw(p, x, y) {
  await p.mouse.click(1200, 820);
  await p.keyboard.press("r");
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x + 120, y + 80, { steps: 8 });
  await p.mouse.up();
  await p.keyboard.press("Escape");
  await p.waitForTimeout(300);
}

const closeDialog = async (p) => {
  await p.locator(".Modal__background").click({ position: { x: 5, y: 5 } });
  await p.locator(".CloudDrawingsDialog").waitFor({ state: "detached" });
};
const openDialog = async (p) => {
  await trigger(p).click();
  await p.locator(".CloudDrawingsDialog").waitFor();
};

try {
  // Clean slate for this user.
  const a = await newPage("A");
  for (const ws of await listWorkspaces(a)) {
    await meApi(a, "DELETE", `/workspaces/${ws.id}?drawings=${ws.deleteMode ? "delete" : "unassign"}`);
  }
  for (const d of await listDrawings(a)) await a.evaluate((id) => fetch(`/api/v2/me/drawings/${id}`, { method: "DELETE" }), d.id);

  results.initialTrigger = await triggerText(a);
  assert.match(results.initialTrigger, /My drawings/);

  // 1. Save the current canvas as a new drawing.
  await draw(a, 300, 250);
  await openDialog(a);
  const nameInput = a.locator(".CloudDrawingsDialog__save input");
  await nameInput.fill("E2E plan");
  await a.getByRole("button", { name: "Save to My drawings" }).click();
  await waitForTrigger(a, /E2E plan.*Saved/);
  await a.keyboard.press("Escape");
  const [saved] = await listDrawings(a);
  assert.equal(saved.name, "E2E plan");
  results.savedId = saved.id;
  assert.equal(await storedElementCount(a, saved.id), 1);

  // 2. Autosave after an edit.
  await draw(a, 550, 250);
  await waitForTrigger(a, /Saving/, 5000);
  await waitForTrigger(a, /E2E plan.*Saved/);
  assert.equal(await storedElementCount(a, saved.id), 2);
  results.autosaved = true;

  // 3. Open it in a different browser (fresh storage) and keep editing there.
  const b = await newPage("B");
  await openDialog(b);
  await b.getByTitle('Open "E2E plan"').click();
  await waitForTrigger(b, /E2E plan.*Saved/);
  await expectEls(b, 2);
  await draw(b, 300, 450);
  await waitForTrigger(b, /Saving/, 5000);
  await waitForTrigger(b, /E2E plan.*Saved/);
  assert.equal(await storedElementCount(b, saved.id), 3);
  results.openedElsewhere = true;

  // 4. A is now stale: its next autosave must not overwrite B's work.
  await draw(a, 800, 250);
  await waitForTrigger(a, /Conflict/);
  assert.equal(await storedElementCount(a, saved.id), 3);
  await openDialog(a);
  await a.getByRole("button", { name: "Load saved version" }).click();
  await waitForTrigger(a, /E2E plan.*Saved/);
  await expectEls(a, 3);
  results.conflictDetectedAndResolved = true;

  // 5. Survives a reload, then keeps autosaving.
  await a.reload();
  await a.waitForSelector("canvas");
  await waitForTrigger(a, /E2E plan.*Saved/);
  await draw(a, 550, 450);
  await waitForTrigger(a, /E2E plan.*Saved/);
  await a.waitForTimeout(2600);
  await waitForTrigger(a, /E2E plan.*Saved/);
  assert.equal(await storedElementCount(a, saved.id), 4);
  results.reloadKeepsLink = true;

  // 6. Rename via the dialog (also updates the trigger) and save a copy.
  await openDialog(a);
  a.once("dialog", (d) => d.accept("Renamed plan"));
  await a.locator(".CloudDrawingsDialog__item-action", { hasText: "Rename" }).first().click();
  await waitForTrigger(a, /Renamed plan.*Saved/);
  await a.waitForTimeout(300);
  await draw(a, 800, 450);
  await waitForTrigger(a, /Renamed plan.*Saved/);
  await a.waitForTimeout(2600);
  assert.equal(await storedElementCount(a, saved.id), 5, "autosave still works after rename (new ETag)");
  results.renamed = (await listDrawings(a)).map((d) => d.name);

  // 7. "New blank drawing" detaches without touching the saved copy.
  await openDialog(a);
  await a.getByRole("button", { name: "New blank drawing" }).click();
  await waitForTrigger(a, /^\s*My drawings\s*$/);
  await draw(a, 300, 250);
  await a.waitForTimeout(3000);
  await expectEls(a, 1);
  assert.equal(await storedElementCount(a, saved.id), 5);
  results.newBlankDetaches = true;

  // 8. Delete.
  await openDialog(a);
  a.once("dialog", (d) => d.accept());
  await a.locator(".CloudDrawingsDialog__item-action--danger").first().click();
  await a.getByText("No saved drawings yet.").waitFor();
  assert.deepEqual(await listDrawings(a), []);
  results.deleted = true;

  const saveAs = async (p, name) => {
    await openDialog(p);
    await p.locator(".CloudDrawingsDialog__save input").fill(name);
    await p.getByRole("button", { name: /^Save (to My drawings|copy)$/ }).click();
    await waitForTrigger(p, new RegExp(`${name}.*Saved`));
    await closeDialog(p);
    return (await listDrawings(p)).find((d) => d.name === name);
  };
  const storedIds = (p, id) => p.evaluate(async (id) => {
    const scene = await (await fetch(`/api/v2/me/drawings/${id}`)).json();
    return scene.elements.filter((e) => !e.isDeleted).map((e) => e.id);
  }, id);
  const localIds = (p) => p.evaluate(() => JSON.parse(localStorage.getItem("excalidraw")).filter((e) => !e.isDeleted).map((e) => e.id));

  // 9. Two tabs of the same browser share the link but not the ETag: a tab
  //    whose canvas is behind must never overwrite the other tab's save.
  await closeDialog(a);
  await openDialog(a);
  a.once("dialog", (d) => d.accept());
  await a.getByRole("button", { name: "New blank drawing" }).click();
  await waitForTrigger(a, /^\s*My drawings\s*$/);
  await draw(a, 300, 250);
  const tabs = await saveAs(a, "Tabs");
  const a2 = await a.context().newPage();
  a2.on("pageerror", (e) => errors.push(`A2: ${e.message}`));
  await a2.goto(BASE + "/");
  await a2.waitForSelector("canvas");
  await waitForTrigger(a2, /Tabs.*Saved/);
  await a2.waitForTimeout(1000);
  const beforeA2 = (await storedIds(a2, tabs.id)).length;
  await draw(a2, 550, 450);
  await waitForTrigger(a2, /Tabs.*Saved/);
  await a2.waitForTimeout(2600);
  const afterA2 = await storedIds(a2, tabs.id);
  assert.equal(afterA2.length, beforeA2 + 1);
  await draw(a, 800, 250);
  await a.waitForTimeout(3500);
  const afterA = await storedIds(a, tabs.id);
  for (const id of afterA2) assert.ok(afterA.includes(id), "tab A must not drop tab A2's saved element");
  results.sameBrowserTabs = `${await triggerText(a)} (${afterA.length} elements stored)`;
  await a2.close();

  // 10. "New blank drawing" saves pending edits first.
  await openDialog(a);
  if (await a.getByRole("button", { name: "Load saved version" }).isVisible()) {
    await a.getByRole("button", { name: "Load saved version" }).click();
    await waitForTrigger(a, /Tabs.*Saved/);
  } else {
    await closeDialog(a);
  }
  const before = (await storedIds(a, tabs.id)).length;
  await draw(a, 300, 600);
  await openDialog(a);
  await a.getByRole("button", { name: "New blank drawing" }).click();
  await waitForTrigger(a, /^\s*My drawings\s*$/);
  assert.equal((await storedIds(a, tabs.id)).length, before + 1, "pending edit flushed before New blank");
  results.newBlankFlushes = true;

  // 11. Opening another drawing while in conflict asks before discarding.
  await draw(a, 300, 250);
  const other = await saveAs(a, "Other");
  await openDialog(a);
  await a.getByTitle('Open "Tabs"').click();
  await waitForTrigger(a, /Tabs.*Saved/);
  await a.evaluate(async (id) => {
    const res = await fetch(`/api/v2/me/drawings/${id}`);
    const scene = await res.json();
    scene.elements = scene.elements.slice(0, 1);
    await fetch(`/api/v2/me/drawings/${id}`, { method: "PUT", headers: { "If-Match": "*" }, body: JSON.stringify(scene) });
  }, tabs.id);
  await draw(a, 800, 600);
  await waitForTrigger(a, /Conflict/);
  const conflictCanvas = await localIds(a);
  let prompt = "";
  a.once("dialog", (d) => { prompt = d.message(); d.dismiss(); });
  await openDialog(a);
  await a.getByTitle('Open "Other"').click();
  await a.waitForTimeout(1000);
  assert.match(prompt, /could not be saved/);
  assert.deepEqual(await localIds(a), conflictCanvas, "canvas kept after cancelling");
  assert.match(await triggerText(a), /Tabs.*Conflict/);
  a.once("dialog", (d) => d.accept());
  await a.getByTitle('Open "Other"').click();
  await waitForTrigger(a, /Other.*Saved/);
  results.openWhileConflictAsks = true;

  // 12. Loading a file (same element IDs) detaches instead of autosaving over.
  const otherStored = await storedIds(a, other.id);
  const fileJson = await a.evaluate(async (id) => {
    const scene = await (await fetch(`/api/v2/me/drawings/${id}`)).json();
    scene.elements = scene.elements.map((e) => ({ ...e, x: e.x + 200, version: e.version + 1 }));
    return JSON.stringify(scene);
  }, other.id);
  const dropFile = () =>
    a.evaluate((json) => {
      const file = new File([json], "backup.excalidraw", { type: "application/vnd.excalidraw+json" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const target = document.querySelector(".excalidraw-container") ?? document.querySelector(".excalidraw");
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 600, clientY: 400 }));
    }, fileJson);
  await dropFile();
  await waitForTrigger(a, /^\s*My drawings\s*$/);
  await draw(a, 900, 700);
  await a.waitForTimeout(3000);
  assert.deepEqual(await storedIds(a, other.id), otherStored, "file load must not autosave over the drawing");
  results.fileLoadDetaches = true;

  // 13. A network error keeps retrying (it is not treated as signed out).
  await openDialog(a);
  a.once("dialog", (d) => d.accept());
  await a.getByTitle('Open "Other"').click();
  await waitForTrigger(a, /Other.*Saved/);
  let aborted = 0;
  await a.route("**/api/v2/me/drawings/*", (route) =>
    route.request().method() === "PUT" && aborted++ === 0 ? route.abort() : route.continue(),
  );
  await draw(a, 300, 700);
  await waitForTrigger(a, /Not saved/, 8000);
  await waitForTrigger(a, /Other.*Saved/, 25000);
  assert.equal((await storedIds(a, other.id)).length, otherStored.length + 1);
  await a.unroute("**/api/v2/me/drawings/*");
  results.networkErrorRetries = true;

  // 14. Loading a file over unsaved (conflicting) edits asks, and can be cancelled.
  await a.evaluate(async (id) => {
    const scene = await (await fetch(`/api/v2/me/drawings/${id}`)).json();
    scene.elements = scene.elements.slice(0, 1);
    await fetch(`/api/v2/me/drawings/${id}`, { method: "PUT", headers: { "If-Match": "*" }, body: JSON.stringify(scene) });
  }, other.id);
  await draw(a, 900, 250);
  await waitForTrigger(a, /Other.*Conflict/);
  const unsavedCanvas = await localIds(a);
  prompt = "";
  a.once("dialog", (d) => { prompt = d.message(); d.dismiss(); });
  await dropFile();
  await a.waitForTimeout(1500);
  assert.match(prompt, /could not be saved/);
  assert.deepEqual(await localIds(a), unsavedCanvas, "canvas kept after cancelling the file load");
  assert.match(await triggerText(a), /Other.*Conflict/);
  a.once("dialog", (d) => d.accept());
  await dropFile();
  await waitForTrigger(a, /^\s*My drawings\s*$/);
  const fileIds = JSON.parse(fileJson).elements.filter((e) => !e.isDeleted).map((e) => e.id).sort();
  await a.waitForFunction(
    (ids) => JSON.stringify(JSON.parse(localStorage.getItem("excalidraw") ?? "[]").filter((e) => !e.isDeleted).map((e) => e.id).sort()) === JSON.stringify(ids),
    fileIds,
    { timeout: 5000 },
  );
  assert.notDeepEqual(await localIds(a), unsavedCanvas, "the file replaced the canvas");
  results.fileLoadOverUnsavedAsks = true;

  // 15. Following a share link saves the pending edit before detaching.
  await openDialog(a);
  a.once("dialog", (d) => d.accept());
  await a.getByTitle('Open "Other"').click();
  await waitForTrigger(a, /Other.*Saved/);
  const otherBeforeLink = (await storedIds(a, other.id)).length;
  await draw(a, 300, 800);
  await a.evaluate(() => { location.hash = "#json=doesnotexist,AAAAAAAAAAAAAAAAAAAAAA"; });
  await waitForTrigger(a, /^\s*My drawings\s*$/);
  for (let i = 0; i < 20 && (await storedIds(a, other.id)).length === otherBeforeLink; i++) {
    await a.waitForTimeout(250);
  }
  assert.equal((await storedIds(a, other.id)).length, otherBeforeLink + 1, "pending edit saved before following the link");
  results.shareLinkFlushes = true;

  // 16. Workspaces: create, New drawing here, move (row menu, drag and drop,
  step('16. Workspaces: create, New drawing here, move (row menu, dr');
  //     bulk), grouping and order, rename, delete (unassign and delete).
  const w = await newPage("W");
  const groupNames = (p) =>
    p.locator('[data-testid="cloud-drawings-group"]').evaluateAll((els) => els.map((e) => e.dataset.groupName));
  const expectGroups = async (p, expected) => {
    let actual;
    for (let i = 0; i < 40; i++) {
      actual = await groupNames(p);
      if (JSON.stringify(actual) === JSON.stringify(expected)) return actual;
      await p.waitForTimeout(250);
    }
    assert.deepEqual(actual, expected);
  };
  const row = (p, name) => p.locator('[data-testid="cloud-drawing-item"]').filter({ has: p.getByTitle(`Open "${name}"`) });
  const wsRow = (p, name) => p.locator(`[data-testid="cloud-workspace-item"][data-workspace-name="${name}"]`);
  const manage = async (p) => {
    await p.getByRole("button", { name: "Manage workspaces" }).click();
    await p.getByTestId("cloud-workspaces-manage").waitFor();
  };
  const backToDrawings = (p) => p.getByRole("button", { name: "Back to drawings" }).click();
  const createWs = async (p, name) => {
    await p.locator(".CloudDrawingsDialog__manage-create input").fill(name);
    await p.getByRole("button", { name: "Create workspace" }).click();
  };
  const reopen = async (p) => {
    await closeDialog(p);
    await openDialog(p);
  };
  // HTML5 drag and drop via dispatched DragEvents (mouse-emulated native
  // drags are flaky in headless Edge); this drives the app's own handlers.
  const dragOnto = async (p, source, target) => {
    const src = await source.elementHandle();
    await p.evaluate((el) => {
      window.__e2eDrag = new DataTransfer();
      el.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: window.__e2eDrag }));
    }, src);
    await p.waitForTimeout(200);
    await target.waitFor({ timeout: 5000 });
    const dst = await target.elementHandle();
    await p.evaluate(([el, from]) => {
      const opts = { bubbles: true, cancelable: true, dataTransfer: window.__e2eDrag };
      el.dispatchEvent(new DragEvent("dragenter", opts));
      el.dispatchEvent(new DragEvent("dragover", opts));
      el.dispatchEvent(new DragEvent("drop", opts));
      from.dispatchEvent(new DragEvent("dragend", opts));
    }, [dst, src]);
  };
  const wsByName = async (p, name) => (await listWorkspaces(p)).find((ws) => ws.name === name);
  const drawingByName = async (p, name) => (await listDrawings(p)).find((d) => d.name === name);

  await openDialog(w);
  await manage(w);
  await createWs(w, "Alpha");
  await wsRow(w, "Alpha").waitFor();
  await createWs(w, "personal");
  await w.getByRole("alert").filter({ hasText: /reserved/ }).waitFor();
  await createWs(w, "ALPHA");
  await w.getByRole("alert").filter({ hasText: /already exists/ }).waitFor();
  await createWs(w, "Beta");
  await wsRow(w, "Beta").waitFor();
  const alpha = await wsByName(w, "Alpha");
  const beta = await wsByName(w, "Beta");
  results.workspacesCreated = (await listWorkspaces(w)).map((ws) => ws.name);

  // New drawing here, from Manage (Alpha is empty, so it has no group header).
  step('New drawing here, from Manage (Alpha is empty, so it has no ');
  w.once("dialog", (d) => d.accept("Alpha plan"));
  await wsRow(w, "Alpha").getByRole("button", { name: "New drawing here" }).click();
  await waitForTrigger(w, /Alpha \/ Alpha plan.*Saved/);
  await draw(w, 300, 250);
  await waitForTrigger(w, /Alpha \/ Alpha plan.*Saved/);
  await w.waitForTimeout(2600);
  let plan = await drawingByName(w, "Alpha plan");
  assert.equal(plan.workspaceId, alpha.id);
  assert.equal(await storedElementCount(w, plan.id), 1);
  results.newDrawingHere = await triggerText(w);

  // Move to Personal via the row menu: same drawing and ETag, autosave continues.
  step('Move to Personal via the row menu: same drawing and ETag, au');
  await openDialog(w);
  await expectGroups(w, ["Personal", "Alpha"]);
  await row(w, "Alpha plan").getByLabel('Move "Alpha plan" to').selectOption({ label: "Personal" });
  await waitForTrigger(w, /Personal \/ Alpha plan/);
  const moved = await drawingByName(w, "Alpha plan");
  assert.equal(moved.workspaceId, null);
  assert.equal(moved.etag, plan.etag, "a move must not change the ETag");
  await expectGroups(w, ["Personal"]); // empty workspaces are hidden
  await closeDialog(w);
  await draw(w, 550, 250);
  await waitForTrigger(w, /Personal \/ Alpha plan.*Saved/);
  await w.waitForTimeout(2600);
  assert.equal(await storedElementCount(w, plan.id), 2);
  assert.doesNotMatch(await triggerText(w), /Conflict/);
  results.moveKeepsAutosave = true;

  // Drag it back onto the (empty, hidden) Alpha workspace.
  step('Drag it back onto the (empty, hidden) Alpha workspace.');
  await openDialog(w);
  await dragOnto(w, row(w, "Alpha plan"), w.getByTestId("cloud-drawings-drop-workspace").filter({ hasText: "Alpha" }));
  await waitForTrigger(w, /Alpha \/ Alpha plan/);
  assert.equal((await drawingByName(w, "Alpha plan")).workspaceId, alpha.id);
  results.dragToEmptyWorkspace = true;

  // A slow list request from page load must not undo a move made meanwhile.
  step("Stale list response after a newer move");
  let holdFirstList = true;
  let releaseStale;
  const staleReleased = new Promise((r) => (releaseStale = r));
  await w.route("**/api/v2/me/drawings", async (route) => {
    if (route.request().method() !== "GET" || !holdFirstList) return route.continue();
    holdFirstList = false;
    const response = await route.fetch(); // still says: in Alpha
    await staleReleased;
    await route.fulfill({ response });
  });
  await closeDialog(w);
  await w.reload();
  await w.waitForSelector("canvas");
  await waitForTrigger(w, /Alpha \/ Alpha plan/);
  await openDialog(w);
  await row(w, "Alpha plan").getByLabel('Move "Alpha plan" to').selectOption({ label: "Beta" });
  await waitForTrigger(w, /Beta \/ Alpha plan/);
  releaseStale();
  await w.waitForTimeout(1500);
  assert.match(await triggerText(w), /Beta \/ Alpha plan/, "a stale list must not revert the move");
  const storedActive = await w.evaluate(() => JSON.parse(localStorage.getItem("excalidraw-azure-active-drawing")));
  assert.equal(storedActive.workspaceId, beta.id);
  await w.unroute("**/api/v2/me/drawings");
  await row(w, "Alpha plan").getByLabel('Move "Alpha plan" to').selectOption({ label: "Alpha" });
  await waitForTrigger(w, /Alpha \/ Alpha plan/);
  results.staleListIgnored = true;

  // Bulk move with a per-drawing failure (one drawing deleted meanwhile).
  step('Bulk move with a per-drawing failure (one drawing deleted me');
  await createDrawingVia(w, "Bulk 1");
  const bulk2 = await createDrawingVia(w, "Bulk 2");
  await reopen(w);
  await row(w, "Bulk 2").waitFor();
  await row(w, "Bulk 1").getByRole("checkbox").check();
  await row(w, "Bulk 2").getByRole("checkbox").check();
  await meApi(w, "DELETE", `/drawings/${bulk2.id}`);
  await w.getByTestId("cloud-drawings-bulk").getByLabel("Move selected drawings to").selectOption({ label: "Beta" });
  await w.getByRole("alert").filter({ hasText: /Could not move 1 of 2 drawings: "Bulk 2"/ }).waitFor();
  assert.equal((await drawingByName(w, "Bulk 1")).workspaceId, beta.id);
  results.bulkPartialFailure = (await w.getByRole("alert").innerText()).trim();

  // Drag from Beta onto the Alpha group header.
  step('Drag from Beta onto the Alpha group header.');
  await dragOnto(w, row(w, "Bulk 1"), w.locator('[data-group-name="Alpha"] .CloudDrawingsDialog__group-header'));
  await w.waitForFunction(() => !document.querySelector('[data-group-name="Beta"]'), null, { timeout: 5000 });
  assert.equal((await drawingByName(w, "Bulk 1")).workspaceId, alpha.id);
  results.dragToGroupHeader = true;

  // Order: Personal first, then by the most recently updated drawing.
  step('Order: Personal first, then by the most recently updated dra');
  await new Promise((r) => setTimeout(r, 1100));
  const gamma = (await meApi(w, "POST", "/workspaces", { name: "Gamma" })).body;
  await createDrawingVia(w, "Gamma doc", gamma.id);
  await reopen(w);
  await expectGroups(w, ["Personal", "Gamma", "Alpha"]);
  await closeDialog(w);
  await new Promise((r) => setTimeout(r, 1100));
  await draw(w, 800, 250);
  await waitForTrigger(w, /Alpha \/ Alpha plan.*Saved/);
  await w.waitForTimeout(2600);
  await openDialog(w);
  results.groupOrder = await expectGroups(w, ["Personal", "Alpha", "Gamma"]);

  // Collapse state isn't remembered.
  step("Collapse state isn't remembered.");
  const alphaToggle = w.locator('[data-group-name="Alpha"] .CloudDrawingsDialog__group-toggle');
  await alphaToggle.click();
  assert.equal(await alphaToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await row(w, "Alpha plan").count(), 0);
  await reopen(w);
  await expectGroups(w, ["Personal", "Alpha", "Gamma"]);
  const expanded = await w.locator(".CloudDrawingsDialog__group-toggle").evaluateAll((els) => els.map((e) => e.getAttribute("aria-expanded")));
  assert.ok(expanded.every((v) => v === "true"), "all groups expanded on open");

  // "Save in" picker.
  step('"Save in" picker.');
  await closeDialog(w);
  await openDialog(w);
  await w.getByRole("button", { name: "Stop saving to this drawing" }).click();
  await w.locator(".CloudDrawingsDialog__save input").fill("Picked");
  await w.getByLabel("Save in workspace").selectOption({ label: "Gamma" });
  await w.getByRole("button", { name: "Save to My drawings" }).click();
  await waitForTrigger(w, /Gamma \/ Picked.*Saved/);
  results.savePicker = await triggerText(w);

  // Open "Alpha plan" again, then rename its workspace: this tab and another
  step('Open "Alpha plan" again, then rename its workspace: this tab');
  // tab show the new location. (The canvas is saved, so no confirm.)
  await w.getByTitle('Open "Alpha plan"').click();
  await waitForTrigger(w, /Alpha \/ Alpha plan.*Saved/);
  const w2 = await w.context().newPage();
  w2.on("pageerror", (e) => errors.push(`W2: ${e.message}`));
  await w2.goto(BASE + "/");
  await w2.waitForSelector("canvas");
  await waitForTrigger(w2, /Alpha \/ Alpha plan/);
  await openDialog(w);
  await manage(w);
  w.once("dialog", (d) => d.accept("Alpha renamed"));
  await wsRow(w, "Alpha").getByRole("button", { name: "Rename" }).click();
  await waitForTrigger(w, /Alpha renamed \/ Alpha plan/);
  await waitForTrigger(w2, /Alpha renamed \/ Alpha plan/);
  results.renameUpdatesLocation = await triggerText(w2);
  await w2.close();

  // Delete a non-empty workspace, moving its drawings to Personal.
  step('Delete a non-empty workspace, moving its drawings to Persona');
  await wsRow(w, "Alpha renamed").getByRole("button", { name: "Delete" }).click();
  await w.getByTestId("cloud-workspace-delete-choice").getByRole("button", { name: "Move drawings to Personal" }).click();
  await wsRow(w, "Alpha renamed").waitFor({ state: "detached" });
  await waitForTrigger(w, /Personal \/ Alpha plan/);
  assert.equal((await drawingByName(w, "Alpha plan")).workspaceId, null);
  assert.equal((await drawingByName(w, "Bulk 1")).workspaceId, null);
  results.deleteUnassign = true;

  // Recreate, move the open drawing into it, then delete it with its drawings.
  step('Recreate, move the open drawing into it, then delete it with');
  await createWs(w, "Delta");
  await wsRow(w, "Delta").waitFor();
  await backToDrawings(w);
  await row(w, "Alpha plan").getByLabel('Move "Alpha plan" to').selectOption({ label: "Delta" });
  await waitForTrigger(w, /Delta \/ Alpha plan/);
  await manage(w);
  await wsRow(w, "Delta").getByRole("button", { name: "Delete" }).click();
  let confirmText = "";
  w.once("dialog", (d) => { confirmText = d.message(); d.accept(); });
  await w.getByTestId("cloud-workspace-delete-choice").getByRole("button", { name: "Delete the drawings too" }).click();
  await wsRow(w, "Delta").waitFor({ state: "detached" });
  assert.match(confirmText, /Permanently delete "Delta" and its 1 drawing/);
  await waitForTrigger(w, /^\s*My drawings\s*$/);
  assert.equal(await drawingByName(w, "Alpha plan"), undefined);
  assert.equal((await meApi(w, "GET", `/drawings/${plan.id}`)).status, 404);
  results.deleteWithDrawings = true;
  await w.screenshot({ path: "drawings-w.png" });

  await a.screenshot({ path: "drawings-a.png" });
  await b.screenshot({ path: "drawings-b.png" });
} catch (err) {
  results.failure = String(err?.stack ?? err);
  const pages = browser.contexts().flatMap((c) => c.pages());
  for (let i = 0; i < pages.length; i++) {
    if (!pages[i].isClosed()) {
      await pages[i].screenshot({ path: `drawings-fail-${i}.png`, timeout: 10000 }).catch(() => {});
    }
  }
} finally {
  results.apiCalls = [...new Set(api)];
  results.pageErrors = errors;
  await browser.close();
}
console.log(JSON.stringify(results, null, 2));
if (results.failure || errors.length) process.exit(1);
