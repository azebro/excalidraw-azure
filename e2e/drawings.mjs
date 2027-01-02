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

  // 6. Inline rename via the dialog (Esc cancels without closing dialog;
  //    Enter commits and updates the trigger) and autosave continues.
  await openDialog(a);
  await a.locator(".CloudDrawingsDialog__item-action", { hasText: "Rename" }).first().click();
  const renameInput = a.getByTestId("cloud-drawing-rename-input");
  await renameInput.fill("Cancelled name");
  await renameInput.press("Escape");
  await a.locator(".CloudDrawingsDialog").waitFor(); // dialog stays open
  assert.match(await triggerText(a), /E2E plan.*Saved/);
  await a.locator(".CloudDrawingsDialog__item-action", { hasText: "Rename" }).first().click();
  await a.getByTestId("cloud-drawing-rename-input").fill("Renamed plan");
  await a.getByTestId("cloud-drawing-rename-input").press("Enter");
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
  await a.locator(".CloudFileDropDialog").getByRole("button", { name: "Replace canvas" }).click();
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
  await a.locator(".CloudFileDropDialog").getByRole("button", { name: "Replace canvas" }).click();
  await a.waitForTimeout(1500);
  assert.match(prompt, /could not be saved/);
  assert.deepEqual(await localIds(a), unsavedCanvas, "canvas kept after cancelling the file load");
  assert.match(await triggerText(a), /Other.*Conflict/);
  a.once("dialog", (d) => d.accept());
  await dropFile();
  await a.locator(".CloudFileDropDialog").getByRole("button", { name: "Replace canvas" }).click();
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
    await p.locator(".CloudDrawingsDialog__toolbar-tabs").getByRole("button", { name: "Workspaces", exact: true }).click();
    await p.getByTestId("cloud-workspaces-manage").waitFor();
  };
  const backToDrawings = (p) => p.locator(".CloudDrawingsDialog__toolbar-tabs").getByRole("button", { name: "Drawings", exact: true }).click();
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

  // 17. Signed-in user display & graceful fallback when /api/v2/me fails or is empty.
  step("17. Signed-in user badge & /api/v2/me fallback");
  const openMenu = async (p) => {
    await p.getByTestId("main-menu-trigger").click();
    await p.getByTestId("cloud-drawings-menu-item").waitFor();
  };
  await closeDialog(w);
  await openDialog(w);
  await w.getByTestId("cloud-drawings-account").waitFor();
  assert.equal((await w.getByTestId("cloud-drawings-user").innerText()).trim(), "Local developer");
  assert.equal(await w.getByTestId("cloud-drawings-signout").isEnabled(), true);
  await closeDialog(w);
  await openMenu(w);
  assert.equal((await w.getByTestId("cloud-drawings-menu-user").innerText()).trim(), "Local developer");
  assert.equal(await w.getByTestId("cloud-drawings-menu-signout").isVisible(), true);
  await w.keyboard.press("Escape");

  const uErrCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const uErr = await uErrCtx.newPage();
  uErr.on("pageerror", (e) => errors.push(`uErr: ${e.message}`));
  await uErr.route("**/api/v2/me", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) }),
  );
  await uErr.goto(BASE + "/");
  await uErr.waitForSelector("canvas", { timeout: 20000 });
  await uErr.waitForTimeout(1000);
  await openDialog(uErr);
  assert.equal((await uErr.getByTestId("cloud-drawings-user").innerText()).trim(), "Signed in");
  assert.equal(await uErr.getByTestId("cloud-drawings-signout").isEnabled(), true);
  await closeDialog(uErr);
  await openMenu(uErr);
  assert.equal(await uErr.getByTestId("cloud-drawings-menu-user").count(), 0);
  assert.equal(await uErr.getByTestId("cloud-drawings-menu-signout").isVisible(), true);
  await uErrCtx.close();

  const uEmptyCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const uEmpty = await uEmptyCtx.newPage();
  uEmpty.on("pageerror", (e) => errors.push(`uEmpty: ${e.message}`));
  await uEmpty.route("**/api/v2/me", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "11111111-2222-3333-4444-555555555555", name: "" }),
    }),
  );
  await uEmpty.goto(BASE + "/");
  await uEmpty.waitForSelector("canvas", { timeout: 20000 });
  await uEmpty.waitForTimeout(1000);
  await openDialog(uEmpty);
  assert.equal((await uEmpty.getByTestId("cloud-drawings-user").innerText()).trim(), "Signed in");
  assert.equal(await uEmpty.getByTestId("cloud-drawings-signout").isEnabled(), true);
  await closeDialog(uEmpty);
  await openMenu(uEmpty);
  assert.equal(await uEmpty.getByTestId("cloud-drawings-menu-user").count(), 0);
  await uEmptyCtx.close();
  results.userBadgeAndFallback = true;

  // 18. Mobile viewport menu status indicator (trigger hidden on mobile).
  step("18. Mobile menu autosave status indicator");
  const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const m = await mobileCtx.newPage();
  m.on("pageerror", (e) => errors.push(`M: ${e.message}`));
  await m.goto(BASE + "/");
  await m.waitForSelector("canvas", { timeout: 20000 });
  await m.waitForTimeout(1200);
  assert.equal(await trigger(m).count(), 0, "top-right trigger is hidden on mobile");
  const drawMobile = async (x, y) => {
    await m.mouse.click(350, 740);
    await m.keyboard.press("r");
    await m.mouse.move(x, y);
    await m.mouse.down();
    await m.mouse.move(x + 80, y + 60, { steps: 6 });
    await m.mouse.up();
    await m.keyboard.press("Escape");
    await m.waitForTimeout(300);
  };
  await drawMobile(100, 220);
  await openMenu(m);
  await m.getByTestId("cloud-drawings-menu-item").click();
  await m.locator(".CloudDrawingsDialog").waitFor();
  await m.locator(".CloudDrawingsDialog__save input").fill("Mobile plan");
  await m.getByRole("button", { name: "Save to My drawings" }).click();
  await m.locator('[data-testid="cloud-drawings-current"]').filter({ hasText: /Saved/ }).waitFor({ timeout: 10000 });
  const mobileDrawing = await drawingByName(m, "Mobile plan");
  await m.keyboard.press("Escape");
  await m.locator(".CloudDrawingsDialog").waitFor({ state: "detached" });
  await openMenu(m);
  assert.equal((await m.getByTestId("cloud-drawings-menu-status").innerText()).trim(), "Saved");
  await m.keyboard.press("Escape");
  await m.evaluate(async (id) => {
    const res = await fetch(`/api/v2/me/drawings/${id}`);
    const scene = await res.json();
    scene.elements = [...scene.elements, { ...scene.elements[0], id: "other-mobile-el", x: 10, version: 1 }];
    await fetch(`/api/v2/me/drawings/${id}`, { method: "PUT", headers: { "If-Match": "*" }, body: JSON.stringify(scene) });
  }, mobileDrawing.id);
  await drawMobile(140, 340);
  await m.waitForTimeout(3000);
  await openMenu(m);
  const mobileStatus = m.getByTestId("cloud-drawings-menu-status");
  assert.equal((await mobileStatus.innerText()).trim(), "Conflict");
  assert.match((await mobileStatus.getAttribute("class")) ?? "", /CloudDrawingsMenuItem__status--problem/);
  await mobileCtx.close();
  results.mobileMenuStatus = true;

  // 19. Keepalive flush (small vs large >56 KiB) + reload ETag reconciliation.
  step("19. Keepalive flush and reload ETag reconciliation");
  const kCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await kCtx.addInitScript(() => {
    window.__putLog = [];
    window.__lastKeepaliveMarker = null;
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(url, window.location.origin);
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        if (method === "PUT" && /^\/api\/v2\/me\/drawings\/[^/]+$/.test(parsed.pathname)) {
          window.__putLog.push({
            pathname: parsed.pathname,
            keepalive: Boolean(init?.keepalive),
            bodyLength: typeof init?.body === "string" ? init.body.length : 0,
          });
          if (init?.keepalive) {
            window.__lastKeepaliveMarker = localStorage.getItem("excalidraw-azure-pending-keepalive");
          }
        }
      } catch {}
      return origFetch(input, init);
    };
    window.__setHidden = (hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
  const k = await kCtx.newPage();
  k.on("pageerror", (e) => errors.push(`K: ${e.message}`));
  await k.goto(BASE + "/");
  await k.waitForSelector("canvas", { timeout: 20000 });
  await k.waitForTimeout(1200);

  await draw(k, 300, 250);
  const kaSmall = await saveAs(k, "Keepalive small");
  const kaSmallBefore = (await storedIds(k, kaSmall.id)).length;
  await k.evaluate(() => { window.__putLog = []; });
  await draw(k, 520, 250);
  await k.evaluate(() => window.__setHidden(true));
  await k.waitForFunction(() => window.__putLog.length > 0, null, { timeout: 8000 });
  const smallLog = await k.evaluate(() => window.__putLog);
  assert.equal(smallLog[0].keepalive, true, "small scene flush must set keepalive: true");
  await waitForTrigger(k, /Keepalive small.*Saved/);
  assert.equal((await storedIds(k, kaSmall.id)).length, kaSmallBefore + 1);
  await k.evaluate(() => window.__setHidden(false));

  // Large scene (>56 KiB): keepalive must NOT be set.
  const largeText = "L".repeat(62000);
  const kaLarge = await createDrawingVia(k, "Keepalive large", null, [
    {
      id: "large-el-1",
      type: "text",
      x: 100,
      y: 100,
      width: 200,
      height: 40,
      angle: 0,
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      index: "a0",
      roundness: null,
      seed: 1,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: null,
      updated: 1,
      link: null,
      locked: false,
      text: largeText,
      fontSize: 16,
      fontFamily: 1,
      textAlign: "left",
      verticalAlign: "top",
      containerId: null,
      originalText: largeText,
      autoResize: true,
      lineHeight: 1.25,
    },
  ]);
  await openDialog(k);
  await k.getByTitle('Open "Keepalive large"').click();
  await waitForTrigger(k, /Keepalive large.*Saved/);
  const kaLargeBefore = (await storedIds(k, kaLarge.id)).length;
  await k.evaluate(() => { window.__putLog = []; });
  await draw(k, 520, 420);
  await k.evaluate(() => window.__setHidden(true));
  await k.waitForFunction(() => window.__putLog.length > 0, null, { timeout: 8000 });
  const largeLog = await k.evaluate(() => window.__putLog);
  assert.equal(largeLog[0].keepalive, false, "large scene (>56 KiB) must NOT set keepalive");
  assert.ok(largeLog[0].bodyLength > 56 * 1024);
  await waitForTrigger(k, /Keepalive large.*Saved/);
  assert.equal((await storedIds(k, kaLarge.id)).length, kaLargeBefore + 1);
  await k.evaluate(() => window.__setHidden(false));

  // Multi-byte UTF-8 scene: UTF-16 .length <= 56 KiB, UTF-8 byteLength > 56 KiB.
  const utf8Text = "界".repeat(25000); // 25,000 chars = 75,000 UTF-8 bytes
  assert.ok(utf8Text.length < 56 * 1024 && Buffer.byteLength(utf8Text, "utf8") > 56 * 1024);
  await createDrawingVia(k, "Keepalive UTF8", null, [
    {
      id: "utf8-el-1",
      type: "text",
      x: 100,
      y: 100,
      width: 200,
      height: 40,
      angle: 0,
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      index: "a0",
      roundness: null,
      seed: 1,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: null,
      updated: 1,
      link: null,
      locked: false,
      text: utf8Text,
      fontSize: 16,
      fontFamily: 1,
      textAlign: "left",
      verticalAlign: "top",
      containerId: null,
      originalText: utf8Text,
      autoResize: true,
      lineHeight: 1.25,
    },
  ]);
  await openDialog(k);
  await k.getByTitle('Open "Keepalive UTF8"').click();
  await waitForTrigger(k, /Keepalive UTF8.*Saved/);
  await k.evaluate(() => { window.__putLog = []; });
  await draw(k, 520, 460);
  await k.evaluate(() => window.__setHidden(true));
  await k.waitForFunction(() => window.__putLog.length > 0, null, { timeout: 8000 });
  const utf8Log = await k.evaluate(() => window.__putLog);
  assert.equal(utf8Log[0].keepalive, false, "multi-byte UTF-8 scene (>56 KiB bytes) must NOT set keepalive");
  await waitForTrigger(k, /Keepalive UTF8.*Saved/);
  await k.evaluate(() => window.__setHidden(false));

  // Reload ETag reconciliation: simulate keepalive PUT landing after unload
  // (localStorage still has baseEtag E1 + pending marker while server has E2).
  await openDialog(k);
  await k.getByRole("button", { name: "New blank drawing" }).click();
  await waitForTrigger(k, /^\s*My drawings\s*$/);
  await draw(k, 280, 250);
  const rec = await saveAs(k, "Reconcile OK");
  const activeBefore = await k.evaluate(() => localStorage.getItem("excalidraw-azure-active-drawing"));
  const baseEtag = JSON.parse(activeBefore).etag;
  await k.evaluate(() => { window.__lastKeepaliveMarker = null; });
  await draw(k, 500, 250);
  await k.evaluate(() => window.__setHidden(true));
  await waitForTrigger(k, /Reconcile OK.*Saved/);
  const savedMarker = await k.evaluate(() => window.__lastKeepaliveMarker);
  assert.ok(savedMarker, "keepalive marker was persisted before PUT");
  const serverAfter = await drawingByName(k, "Reconcile OK");
  assert.notEqual(serverAfter.etag.replace(/^"|"$/g, ""), baseEtag.replace(/^"|"$/g, ""));
  await k.evaluate(([activeJson, markerJson]) => {
    localStorage.setItem("excalidraw-azure-active-drawing", activeJson);
    localStorage.setItem("excalidraw-azure-pending-keepalive", markerJson);
  }, [activeBefore, savedMarker]);
  await k.reload();
  await k.waitForSelector("canvas", { timeout: 20000 });
  await k.waitForFunction(
    () => localStorage.getItem("excalidraw-azure-pending-keepalive") === null,
    null,
    { timeout: 10000 },
  );
  assert.match(await triggerText(k), /Reconcile OK.*Saved/, "landed keepalive save must reconcile without false Conflict");
  assert.equal(await k.evaluate(() => localStorage.getItem("excalidraw-azure-pending-keepalive")), null);
  assert.equal(
    await k.evaluate(() =>
      JSON.parse(localStorage.getItem("excalidraw-azure-active-drawing")).etag.replace(/^"|"$/g, ""),
    ),
    serverAfter.etag.replace(/^"|"$/g, ""),
  );

  // Genuine external edit with stale marker MUST still produce Conflict.
  await k.evaluate(async (id) => {
    const res = await fetch(`/api/v2/me/drawings/${id}`);
    const scene = await res.json();
    scene.elements = scene.elements.slice(0, 1);
    await fetch(`/api/v2/me/drawings/${id}`, { method: "PUT", headers: { "If-Match": "*" }, body: JSON.stringify(scene) });
  }, rec.id);
  await k.evaluate(([activeJson, markerJson]) => {
    localStorage.setItem("excalidraw-azure-active-drawing", activeJson);
    localStorage.setItem("excalidraw-azure-pending-keepalive", markerJson);
  }, [activeBefore, savedMarker]);
  await k.reload();
  await k.waitForSelector("canvas", { timeout: 20000 });
  await k.waitForFunction(
    () => localStorage.getItem("excalidraw-azure-pending-keepalive") === null,
    null,
    { timeout: 10000 },
  );
  await draw(k, 740, 250);
  await waitForTrigger(k, /Reconcile OK.*Conflict/);
  assert.equal(await k.evaluate(() => localStorage.getItem("excalidraw-azure-pending-keepalive")), null);
  results.keepaliveAndReconciliation = true;

  // 20. Sign-out flows: unsaved conflict cancel, pending flush, unlinked canvas.
  step("20. Sign-out flows");
  // 20a. Unsaved conflict -> dismiss confirm keeps user signed in and linked.
  let signOutPrompt = "";
  k.once("dialog", (d) => { signOutPrompt = d.message(); d.dismiss(); });
  await openDialog(k);
  await k.getByTestId("cloud-drawings-signout").click();
  await k.waitForTimeout(500);
  assert.match(signOutPrompt, /could not be saved.*Sign out anyway/);
  assert.ok(!k.url().includes("/.auth/logout"));
  assert.ok(await k.evaluate(() => localStorage.getItem("excalidraw-azure-active-drawing")) !== null);

  // 20b. Pending edit on a linked drawing -> flushes, clears active link &
  //      local canvas, and navigates to /.auth/logout with no prompt.
  await k.getByRole("button", { name: "Load saved version" }).click();
  await waitForTrigger(k, /Reconcile OK.*Saved/);
  const beforeSignOutCount = (await storedIds(k, rec.id)).length;
  let unexpectedDialog = null;
  const onUnexpected = (d) => { unexpectedDialog = d.message(); d.dismiss(); };
  k.on("dialog", onUnexpected);
  await draw(k, 320, 480);
  await openDialog(k);
  await Promise.all([
    k.waitForURL(/\/\.auth\/logout\?post_logout_redirect_uri=\/$/, { timeout: 10000 }),
    k.getByTestId("cloud-drawings-signout").click(),
  ]);
  k.off("dialog", onUnexpected);
  assert.equal(unexpectedDialog, null, "sign-out with flushable edits must not prompt");
  assert.match(await k.locator("body").innerText(), /Signed out/);
  await k.goto(BASE + "/");
  await k.waitForSelector("canvas", { timeout: 20000 });
  assert.equal((await storedIds(k, rec.id)).length, beforeSignOutCount + 1, "pending edit flushed before sign-out");
  assert.equal(await k.evaluate(() => localStorage.getItem("excalidraw-azure-active-drawing")), null);
  assert.equal(await k.evaluate(() => localStorage.getItem("excalidraw-azure-pending-keepalive")), null);
  assert.ok(
    !(await k.evaluate(() => localStorage.getItem("excalidraw-state") ?? "")).includes("Reconcile OK"),
    "signed-out drawing name must not remain in excalidraw-state",
  );
  assert.equal(
    await k.evaluate(() => {
      const raw = localStorage.getItem("excalidraw");
      return raw ? JSON.parse(raw).filter((e) => !e.isDeleted).length : 0;
    }),
    0,
    "local canvas must be cleared on sign-out",
  );

  // 20c. Unlinked non-empty canvas via Main Menu Sign out.
  await draw(k, 300, 300);
  let unlinkedPrompt = "";
  k.once("dialog", (d) => { unlinkedPrompt = d.message(); d.dismiss(); });
  await openMenu(k);
  await k.getByTestId("cloud-drawings-menu-signout").click();
  await k.waitForTimeout(500);
  assert.match(unlinkedPrompt, /not saved to My drawings.*Sign out anyway/);
  assert.ok(!k.url().includes("/.auth/logout"));
  k.once("dialog", (d) => d.accept());
  await openMenu(k);
  await Promise.all([
    k.waitForURL(/\/\.auth\/logout\?post_logout_redirect_uri=\/$/, { timeout: 10000 }),
    k.getByTestId("cloud-drawings-menu-signout").click(),
  ]);
  await k.goto(BASE + "/");
  await k.waitForSelector("canvas", { timeout: 20000 });
  assert.ok(
    !(await k.evaluate(() => localStorage.getItem("excalidraw-state") ?? "")).includes("Reconcile OK"),
    "excalidraw-state must not retain previous drawing name",
  );
  assert.equal(
    await k.evaluate(() => {
      const raw = localStorage.getItem("excalidraw");
      return raw ? JSON.parse(raw).filter((e) => !e.isDeleted).length : 0;
    }),
    0,
    "unlinked local canvas must be cleared on sign-out",
  );
  await kCtx.close();
  results.signOutFlows = true;

  // 21. Search, sort, storage summary & inline rename (blur-to-save).
  step("21. Search, sort, storage summary & inline rename");
  const zCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const z = await zCtx.newPage();
  z.on("pageerror", (e) => errors.push(`Z: ${e.message}`));
  await z.goto(BASE + "/");
  await z.waitForSelector("canvas", { timeout: 20000 });
  await z.waitForTimeout(1200);
  // Clean slate for sections 21-24.
  for (const ws of await listWorkspaces(z)) {
    await meApi(z, "DELETE", `/workspaces/${ws.id}?drawings=${ws.deleteMode ? "delete" : "unassign"}`);
  }
  for (const d of await listDrawings(z)) {
    await z.evaluate((id) => fetch(`/api/v2/me/drawings/${id}`, { method: "DELETE" }), d.id);
  }
  const wsEng = (await meApi(z, "POST", "/workspaces", { name: "Engineering" })).body;
  const wsArt = (await meApi(z, "POST", "/workspaces", { name: "Design" })).body;
  const elStub = (id, x = 10) => ({
    id, type: "rectangle", x, y: 10, width: 80, height: 60, angle: 0,
    strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
    strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100,
    groupIds: [], frameId: null, index: "a0", roundness: null, seed: 1,
    version: 1, versionNonce: 1, isDeleted: false, boundElements: null,
    updated: 1, link: null, locked: false,
  });
  await createDrawingVia(z, "Zeta spec", wsEng.id, [elStub("z1")]);
  await new Promise((r) => setTimeout(r, 150));
  const alphaDoc = await createDrawingVia(z, "Alpha spec", wsEng.id, [elStub("a1")]);
  await createDrawingVia(z, "Mockup", wsArt.id, [elStub("m1")]);
  await openDialog(z);
  const summaryText = await z.getByTestId("cloud-drawings-summary").innerText();
  assert.match(summaryText, /^3 drawings · /);

  // Collapse Engineering, then search should auto-expand it and hide Design.
  await z.locator('[data-group-name="Engineering"] .CloudDrawingsDialog__group-toggle').click();
  assert.equal(await z.locator('[data-testid="cloud-drawing-item"]').count(), 1);
  await z.getByTestId("cloud-drawings-search").fill("alpha");
  await z.waitForFunction(() => document.querySelectorAll('[data-testid="cloud-drawing-item"]').length === 1);
  assert.equal(await z.locator('[data-group-name="Design"]').count(), 0);
  await z.getByTestId("cloud-drawings-select-visible").click();
  assert.match(await z.getByTestId("cloud-drawings-bulk").innerText(), /1 selected/);
  await z.getByTestId("cloud-drawings-search").fill("no-such-match");
  await z.getByText(/No drawings match/).waitFor();
  await z.getByRole("button", { name: "Clear search" }).click();

  // Sort by Name (A-Z): Alpha spec before Zeta spec, Design before Engineering.
  await z.locator('[data-group-name="Engineering"] .CloudDrawingsDialog__group-toggle').click();
  await z.getByTestId("cloud-drawings-sort").selectOption("name");
  const sortedGroups = await z.locator('[data-testid="cloud-drawings-group"]').evaluateAll((els) => els.map((e) => e.dataset.groupName));
  assert.deepEqual(sortedGroups, ["Personal", "Design", "Engineering"]);
  const engNames = await z.locator('[data-group-name="Engineering"] .CloudDrawingsDialog__item-name').allInnerTexts();
  assert.deepEqual(engNames, ["Alpha spec", "Zeta spec"]);

  // Inline rename via blur-to-save.
  await z.locator('[data-testid="cloud-drawing-item"][data-drawing-id="' + alphaDoc.id + '"] button', { hasText: "Rename" }).click();
  await z.getByTestId("cloud-drawing-rename-input").fill("Beta spec");
  await z.getByTestId("cloud-drawing-rename-input").blur();
  await z.locator('[data-testid="cloud-drawing-item"][data-drawing-id="' + alphaDoc.id + '"] .CloudDrawingsDialog__item-name', { hasText: "Beta spec" }).waitFor();
  results.searchSortRenameSummary = true;

  // 22. Duplicate drawing (opens active drawing, draws pending edit, verifies flush + copy).
  step("22. Duplicate drawing");
  await z.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${alphaDoc.id}"] .CloudDrawingsDialog__item-open`).click();
  await waitForTrigger(z, /Beta spec.*Saved/);
  const beforeDupEls = await storedElementCount(z, alphaDoc.id);
  await draw(z, 420, 260); // pending edit (mid-debounce)
  await openDialog(z);
  await z.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${alphaDoc.id}"]`).getByTestId("cloud-drawing-duplicate").click();
  await z.getByText('Beta spec (copy)').waitFor();
  const afterDup = await listDrawings(z);
  const dupRow = afterDup.find((d) => d.name === "Beta spec (copy)");
  assert.ok(dupRow, "duplicated drawing created");
  assert.equal(dupRow.workspaceId, wsEng.id, "duplicate inherits workspaceId");
  assert.equal(await storedElementCount(z, dupRow.id), beforeDupEls + 1, "pending edit flushed before duplicate");
  results.duplicated = true;

  // 23. ZIP backup export & round-trip import (plus partial failure on corrupt entry).
  step("23. ZIP backup export & round-trip import");
  const [download] = await Promise.all([
    z.waitForEvent("download"),
    z.getByTestId("cloud-drawings-export-zip").click(),
  ]);
  const dlPath = await download.path();
  assert.ok(download.suggestedFilename().endsWith(".zip"));
  const fs = await import("node:fs");
  const zipBytes = fs.readFileSync(dlPath);
  assert.equal(zipBytes.readUInt32LE(0), 0x04034b50, "exported file is valid PKZIP");
  await z.getByTestId("cloud-drawings-import-input").setInputFiles({
    name: download.suggestedFilename(),
    mimeType: "application/zip",
    buffer: zipBytes,
  });
  const preview = z.getByTestId("cloud-drawings-import-preview");
  await preview.waitFor();
  assert.match(await preview.innerText(), /4 drawings ready to import/);
  assert.match(await preview.innerText(), /4 name collisions/);
  await preview.getByRole("button", { name: /^Import \d+ drawing/ }).click();
  await z.getByText(/Imported 4 drawings/).waitFor({ timeout: 15000 });
  assert.equal((await listDrawings(z)).length, 8, "imported copies added without overwriting originals");

  // Corrupt JSON standalone file + valid standalone .excalidraw file (partial resilience).
  const validPayload = JSON.stringify({ type: "excalidraw", version: 2, elements: [elStub("imp-ok")] });
  await z.getByTestId("cloud-drawings-import-input").setInputFiles([
    { name: "ValidOne.excalidraw", mimeType: "application/json", buffer: Buffer.from(validPayload) },
    { name: "Corrupt.excalidraw", mimeType: "application/json", buffer: Buffer.from("{not json") },
  ]);
  await preview.waitFor();
  assert.match(await preview.innerText(), /1 drawing ready to import/);
  assert.match(await preview.innerText(), /1 entry skipped/);
  await preview.getByRole("button", { name: /^Import \d+ drawing/ }).click();
  await z.getByText(/Imported 1 drawing/).waitFor({ timeout: 10000 });
  assert.equal((await listDrawings(z)).length, 9);
  results.zipExportImport = true;

  // 24. Drag-and-drop Append to canvas (preserves active link, distinct IDs, autosaves).
  step("24. Drag-and-drop Append to canvas");
  await closeDialog(z);
  await draw(z, 260, 260);
  const appendTarget = await saveAs(z, "Append host");
  const hostIdsBefore = await storedIds(z, appendTarget.id);
  const appendPayload = JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: [elStub(hostIdsBefore[0], 20)], // deliberately colliding ID
    appState: {},
    files: {},
  });
  await z.evaluate((json) => {
    const file = new File([json], "extra.excalidraw", { type: "application/vnd.excalidraw+json" });
    const dt = new DataTransfer();
    dt.items.add(file);
    const target = document.querySelector(".excalidraw-container") ?? document.querySelector(".excalidraw");
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 600, clientY: 400 }));
  }, appendPayload);
  await z.locator(".CloudFileDropDialog").getByRole("button", { name: "Append to canvas" }).click();
  await waitForTrigger(z, /Append host.*Saved/);
  await z.waitForTimeout(2600);
  const hostIdsAfter = await storedIds(z, appendTarget.id);
  assert.equal(hostIdsAfter.length, hostIdsBefore.length + 1, "appended element persisted via autosave");
  assert.ok(hostIdsAfter.includes(hostIdsBefore[0]), "original element preserved");
  assert.equal(new Set(hostIdsAfter).size, hostIdsAfter.length, "all element IDs distinct");
  await zCtx.close();
  results.appendToCanvas = true;

  // 25. Version history: burst grouping, read-only canvas preview, open-as-copy, restore + If-Match 412.
  step("25. Version history preview, open-as-copy, and restore");
  const hCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const h = await hCtx.newPage();
  h.on("pageerror", (e) => errors.push(`H: ${e.message}`));
  await h.goto(BASE + "/");
  await h.waitForSelector("canvas", { timeout: 20000 });
  await h.waitForTimeout(1000);
  const vDoc = await createDrawingVia(h, "History plan", null, [elStub("vh-1", 0)]);
  const v2 = await h.evaluate(async ([id, etag, els]) => {
    const r = await fetch(`/api/v2/me/drawings/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ type: "excalidraw", version: 2, elements: els, appState: {}, files: {} }),
    });
    return { status: r.status, body: await r.json() };
  }, [vDoc.id, vDoc.etag, [elStub("vh-1", 0), elStub("vh-2", 40)]]);
  assert.equal(v2.status, 200);
  const vRenamed = await h.evaluate(async ([id, etag]) => {
    const r = await fetch(`/api/v2/me/drawings/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ name: "History plan v2" }),
    });
    return { status: r.status, body: await r.json() };
  }, [vDoc.id, v2.body.etag]);
  assert.equal(vRenamed.status, 200);
  const v3 = await h.evaluate(async ([id, etag, els]) => {
    const r = await fetch(`/api/v2/me/drawings/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ type: "excalidraw", version: 2, elements: els, appState: {}, files: {} }),
    });
    return { status: r.status, body: await r.json() };
  }, [vDoc.id, vRenamed.body.etag, [elStub("vh-1", 0), elStub("vh-2", 40), elStub("vh-3", 80)]]);
  assert.equal(v3.status, 200);

  // Open the drawing as active, then inspect History.
  await openDialog(h);
  await h.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${vDoc.id}"] .CloudDrawingsDialog__item-open`).click();
  await waitForTrigger(h, /History plan v2.*Saved/);
  await expectEls(h, 3);
  await openDialog(h);
  await h.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${vDoc.id}"]`).getByTestId("cloud-drawing-history").click();
  await h.getByTestId("version-history-view").waitFor();
  await h.getByTestId("version-history-list").waitFor();
  assert.match(await h.getByTestId("version-history-retention").innerText(), /30 days/);

  // Expand/collapse autosave burst toggle genuinely collapses and re-expands.
  const burstToggle = h.getByTestId("version-burst-toggle");
  const versionItems = h.getByTestId("version-history-item");
  if ((await burstToggle.count()) > 0) {
    const initialExpanded = (await burstToggle.first().getAttribute("aria-expanded")) === "true";
    if (initialExpanded) {
      await burstToggle.first().click();
      assert.equal(await burstToggle.first().getAttribute("aria-expanded"), "false", "burst must collapse");
      assert.equal(await versionItems.count(), 1, "collapsed burst shows only head version");
      await burstToggle.first().click();
      assert.equal(await burstToggle.first().getAttribute("aria-expanded"), "true", "burst must re-expand");
    } else {
      await burstToggle.first().click();
      assert.equal(await burstToggle.first().getAttribute("aria-expanded"), "true", "burst must expand");
    }
  }
  const countBeforeRestore = await versionItems.count();
  assert.ok(countBeforeRestore >= 4, `expected >=4 versions in history, got ${countBeforeRestore}`);

  // Select the oldest version (1 element) and verify read-only canvas preview renders.
  await versionItems.last().click();
  const previewCanvas = h.getByTestId("version-preview-canvas");
  await previewCanvas.waitFor({ timeout: 10000 });
  const dims = await previewCanvas.evaluate((c) => ({ w: c.width, h: c.height }));
  assert.ok(dims.w > 0 && dims.h > 0, `expected non-zero preview canvas, got ${JSON.stringify(dims)}`);

  // Open as new copy -> opens 1-element copy on canvas while original stays at 3 elements.
  await h.getByTestId("version-open-copy-btn").click();
  await h.locator(".CloudDrawingsDialog").waitFor({ state: "detached", timeout: 10000 });
  await expectEls(h, 1);
  assert.equal(await storedElementCount(h, vDoc.id), 3, "original drawing untouched after open-as-copy");

  // Re-open original drawing (3 elements), open History, restore oldest (1 element).
  await openDialog(h);
  await h.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${vDoc.id}"] .CloudDrawingsDialog__item-open`).click();
  await waitForTrigger(h, /History plan v2.*Saved/);
  await expectEls(h, 3);
  await openDialog(h);
  await h.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${vDoc.id}"]`).getByTestId("cloud-drawing-history").click();
  await h.getByTestId("version-history-view").waitFor();
  await h.getByTestId("version-history-list").waitFor();
  if ((await burstToggle.count()) > 0 && (await burstToggle.first().getAttribute("aria-expanded")) === "false") {
    await burstToggle.first().click();
  }
  const oldestVid = await h.getByTestId("version-history-item").last().getAttribute("data-version-id");
  await h.getByTestId("version-history-item").last().click();
  await h.getByTestId("version-preview-canvas").waitFor({ timeout: 10000 });
  await h.getByTestId("version-restore-btn").click();
  await h.getByText(/Canvas reloaded/).waitFor({ timeout: 10000 });
  await expectEls(h, 1);
  assert.equal(await storedElementCount(h, vDoc.id), 1, "active drawing restored to 1 element");

  // Confirm stale If-Match returns 412 on version restore endpoint.
  const staleRestore = await h.evaluate(async ([id, vid, etag]) => {
    const r = await fetch(`/api/v2/me/drawings/${id}/versions/${encodeURIComponent(vid)}/restore`, {
      method: "POST",
      headers: { "If-Match": etag },
    });
    return r.status;
  }, [vDoc.id, oldestVid, vDoc.etag]);
  assert.equal(staleRestore, 412);
  // Confirm non-destructive history (version count increased).
  const versionsAfter = (await meApi(h, "GET", `/drawings/${vDoc.id}/versions`)).body.versions;
  assert.equal(versionsAfter.length, countBeforeRestore + 1, "restore appends a new current version");
  assert.equal(versionsAfter[0].name, "History plan v2", "restore preserves current renamed title");
  results.versionHistory = true;

  // 26. Trash tab: retention footer, locate by ID, restore back to Personal.
  step("26. Recently deleted (Trash) restore");
  const trashDoc = await createDrawingVia(h, "To trash and back", null, [elStub("tr-1", 0), elStub("tr-2", 50)]);
  assert.equal((await meApi(h, "DELETE", `/drawings/${trashDoc.id}`)).status, 204);
  await closeDialog(h);
  await openDialog(h);
  await h.getByTestId("cloud-drawings-tab-trash").click();
  await h.getByTestId("cloud-trash-view").waitFor();
  assert.match(await h.getByTestId("trash-retention").innerText(), /30 days/);
  const trashRow = h.locator(`[data-testid="cloud-trash-item"][data-drawing-id="${trashDoc.id}"]`);
  await trashRow.waitFor();
  await trashRow.getByTestId("cloud-trash-restore").click();
  await trashRow.waitFor({ state: "detached", timeout: 10000 });
  assert.equal(await storedElementCount(h, trashDoc.id), 2, "restored drawing keeps all elements");
  results.trashRestore = true;

  // 27. Mobile 375x812 smoke check for DrawingRow (5 controls) and VersionHistoryView.
  step("27. Mobile 375x812 layout check");
  await h.setViewportSize({ width: 375, height: 812 });
  await h.locator(".CloudDrawingsDialog .Modal__close, .CloudDrawingsDialog button[aria-label='Close']").first().click();
  await h.locator(".CloudDrawingsDialog").waitFor({ state: "detached" });
  await h.getByTestId("main-menu-trigger").click();
  await h.getByTestId("cloud-drawings-menu-item").click();
  await h.locator(".CloudDrawingsDialog").waitFor();
  const rowOverflow = await h.evaluate(() => {
    const d = document.querySelector(".CloudDrawingsDialog");
    return d ? d.scrollWidth > d.clientWidth + 4 : false;
  });
  assert.equal(rowOverflow, false, "mobile My drawings dialog must not overflow horizontally");
  await h.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${vDoc.id}"]`).getByTestId("cloud-drawing-history").click();
  await h.getByTestId("version-history-view").waitFor();
  await h.getByTestId("version-preview-canvas").waitFor({ timeout: 10000 });
  const histOverflow = await h.evaluate(() => {
    const d = document.querySelector(".CloudDrawingsDialog");
    return d ? d.scrollWidth > d.clientWidth + 4 : false;
  });
  assert.equal(histOverflow, false, "mobile Version history view must not overflow horizontally");
  await hCtx.close();
  results.mobileHistoryLayout = true;

  // 28. Cross-browser cloud library sync & deletion non-resurrection.
  step("28. Cloud library sync & deletion non-resurrection");
  const getCloudLib = (p) => p.evaluate(async () => {
    const r = await fetch("/api/v2/me/library");
    if (r.status === 404) return null;
    return { status: r.status, etag: r.headers.get("ETag"), body: await r.json() };
  });
  const waitForLibCount = async (p, count, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    let last = -1;
    while (Date.now() < deadline) {
      last = await p.evaluate(async () => {
        const r = await fetch("/api/v2/me/library");
        if (r.status === 404) return 0;
        if (!r.ok) return -1;
        const data = await r.json();
        return Array.isArray(data.libraryItems) ? data.libraryItems.length : -1;
      });
      if (last === count) return;
      await p.waitForTimeout(250);
    }
    throw new Error(`Timed out waiting for cloud library count ${count} (last=${last})`);
  };
  const openLibrary = async (p) => {
    await p.locator('button.sidebar-trigger[aria-label*="Library"], button[aria-label="Library"], label[title*="Library"]').first().click();
    await p.locator(".layer-ui__library").waitFor({ timeout: 10000 });
  };
  const makeLibPack = (items) => JSON.stringify({ type: "excalidrawlib", version: 2, libraryItems: items });
  const makeLibItem = (id, name, width = 100) => ({
    id,
    name,
    status: "published",
    created: 1700000000000,
    elements: [{
      id: `el-${id}`,
      type: "rectangle",
      x: 0,
      y: 0,
      width,
      height: 60,
      angle: 0,
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      index: "a0",
      roundness: null,
      seed: id.split("").reduce((s, c) => s + c.charCodeAt(0), 1),
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: null,
      updated: 1700000000000,
      link: null,
      locked: false,
    }],
  });
  const seedIdbLibrary = (p, items) => p.evaluate(async (libraryItems) => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open("excalidraw-library-db");
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("excalidraw-library-store")) {
          req.result.createObjectStore("excalidraw-library-store");
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("excalidraw-library-store", "readwrite");
        tx.objectStore("excalidraw-library-store").put({ libraryItems }, "libraryData");
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      req.onerror = () => reject(req.error);
    });
  }, items);
  const readIdbLibrary = (p) => p.evaluate(async () => {
    return await new Promise((resolve) => {
      const req = indexedDB.open("excalidraw-library-db");
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("excalidraw-library-store")) { db.close(); resolve([]); return; }
        const tx = db.transaction("excalidraw-library-store", "readonly");
        const get = tx.objectStore("excalidraw-library-store").get("libraryData");
        get.onsuccess = () => { db.close(); resolve(get.result?.libraryItems ?? []); };
        get.onerror = () => { db.close(); resolve([]); };
      };
      req.onerror = () => resolve([]);
    });
  });

  // Reset server library to empty first.
  const laCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const la = await laCtx.newPage();
  let expectImportError = null;
  la.on("pageerror", (e) => {
    if (expectImportError && expectImportError.test(e.message)) return;
    errors.push(`LA: ${e.message}`);
  });
  await la.route("https://libraries.excalidraw.com/**", (route) => {
    const url = route.request().url();
    if (url.includes("pack-alpha.excalidrawlib")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: makeLibPack([makeLibItem("lib-alpha", "Alpha Box", 100)]) });
    }
    if (url.includes("pack-beta.excalidrawlib")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: makeLibPack([makeLibItem("lib-beta", "Beta Box", 160)]) });
    }
    if (url.includes("pack-bad.excalidrawlib")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: "{not valid json" });
    }
    return route.fulfill({ status: 404, body: "not found" });
  });
  await la.goto(BASE + "/");
  await la.waitForSelector("canvas", { timeout: 20000 });
  await la.waitForTimeout(1000);
  // Seed clean empty cloud library for deterministic start.
  await la.evaluate(async (body) => {
    await fetch("/api/v2/me/library", { method: "PUT", headers: { "Content-Type": "application/json" }, body });
  }, makeLibPack([]));
  await la.goto(BASE + "/");
  await la.waitForSelector("canvas", { timeout: 20000 });
  await la.waitForTimeout(1200);

  // Add a custom shape to the library via UI (draw -> select all -> Add to library).
  await draw(la, 320, 260);
  await la.keyboard.press("ControlOrMeta+a");
  await openLibrary(la);
  await la.locator(".library-unit__dragger.library-unit__pulse").waitFor({ timeout: 10000 });
  await la.locator(".library-unit__dragger.library-unit__pulse").click({ force: true });
  await waitForLibCount(la, 1);
  const customLib = await getCloudLib(la);
  const customId = customLib.body.libraryItems[0].id;

  // Fresh Browser B receives the custom shape automatically.
  const lbCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const lb = await lbCtx.newPage();
  lb.on("pageerror", (e) => errors.push(`LB: ${e.message}`));
  await lb.route("https://libraries.excalidraw.com/**", (route) => {
    const url = route.request().url();
    if (url.includes("pack-beta.excalidrawlib")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: makeLibPack([makeLibItem("lib-beta", "Beta Box", 160)]) });
    }
    return route.fulfill({ status: 404, body: "not found" });
  });
  await lb.goto(BASE + "/");
  await lb.waitForSelector("canvas", { timeout: 20000 });
  await lb.waitForTimeout(1200);
  await openLibrary(lb);
  await lb.locator(".library-unit").filter({ hasNot: lb.locator(".library-unit--skeleton") }).first().waitFor({ timeout: 10000 });
  const lbItems = await readIdbLibrary(lb);
  assert.equal(lbItems.length, 1, "Browser B synced library item automatically");
  assert.equal(lbItems[0].id, customId);

  // Remove the item in Browser B via UI -> reload Browser A -> deleted item does NOT resurrect.
  await lb.locator(".library-unit").first().hover();
  await lb.locator(".library-unit__checkbox").first().click();
  await lb.locator(".library-menu-dropdown-container button").first().click();
  await lb.locator(".dropdown-menu-item").filter({ hasText: /Remove|Reset/i }).first().click();
  const confirmRemove = lb.locator(".confirm-dialog").getByRole("button", { name: /Confirm/i }).first();
  await confirmRemove.waitFor({ timeout: 5000 });
  await confirmRemove.click();
  await waitForLibCount(lb, 0);
  await la.reload();
  await la.waitForSelector("canvas", { timeout: 20000 });
  await la.waitForTimeout(1200);
  assert.equal((await readIdbLibrary(la)).length, 0, "deleted item did not resurrect on Browser A reload");
  results.libraryCrossBrowserSync = true;

  // 29. Concurrent stale-tab merge safety (both additions survive 412 merge).
  step("29. Concurrent stale-tab library merge safety");
  const basePack = makeLibPack([makeLibItem("lib-base", "Base Box", 80)]);
  await la.evaluate(async (body) => {
    await fetch("/api/v2/me/library", { method: "PUT", headers: { "Content-Type": "application/json" }, body });
  }, basePack);
  await Promise.all([la.goto(BASE + "/"), lb.goto(BASE + "/")]);
  await Promise.all([la.waitForSelector("canvas", { timeout: 20000 }), lb.waitForSelector("canvas", { timeout: 20000 })]);
  await la.waitForTimeout(1200);

  // Browser A installs Alpha via #addLibrary= -> server has [lib-alpha, lib-base].
  la.once("dialog", (d) => d.accept());
  await la.evaluate(() => { window.location.hash = "#addLibrary=https%3A%2F%2Flibraries.excalidraw.com%2Fpack-alpha.excalidrawlib"; });
  await waitForLibCount(la, 2);

  // Browser B (still stale at ETag of [lib-base]) installs Beta via #addLibrary= -> 412 -> merges -> ALL 3 survive!
  lb.once("dialog", (d) => d.accept());
  await lb.evaluate(() => { window.location.hash = "#addLibrary=https%3A%2F%2Flibraries.excalidraw.com%2Fpack-beta.excalidrawlib"; });
  await waitForLibCount(lb, 3);
  const mergedIds = (await getCloudLib(lb)).body.libraryItems.map((i) => i.id).sort();
  assert.deepEqual(mergedIds, ["lib-alpha", "lib-base", "lib-beta"], "stale-tab 412 merge must preserve all items");
  results.libraryStaleTabMerge = true;

  // 30. #addLibrary= duplicate dedup, malformed payload, and disallowed domain resilience.
  step("30. #addLibrary= dedup, malformed, and disallowed URLs");
  la.once("dialog", (d) => d.accept());
  await la.evaluate(() => { window.location.hash = "#addLibrary=https%3A%2F%2Flibraries.excalidraw.com%2Fpack-alpha.excalidrawlib"; });
  await la.waitForTimeout(1500);
  assert.equal((await getCloudLib(la)).body.libraryItems.length, 3, "duplicate #addLibrary= pack must not duplicate items");

  expectImportError = /Expected property name|JSON/i;
  try {
    await la.evaluate(() => { window.location.hash = "#addLibrary=https%3A%2F%2Flibraries.excalidraw.com%2Fpack-bad.excalidrawlib"; });
    await la.locator('[role="dialog"]').filter({ hasText: /JSON/i }).waitFor({ timeout: 10000 });
    await la.keyboard.press("Escape");
    await la.locator('[role="dialog"]').waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  } finally {
    expectImportError = null;
  }
  assert.equal((await getCloudLib(la)).body.libraryItems.length, 3, "malformed #addLibrary= must not damage cloud library");

  expectImportError = /Invalid or disallowed library URL/i;
  try {
    await la.evaluate(() => { window.location.hash = "#addLibrary=https%3A%2F%2Fevil.example%2Fbad.excalidrawlib"; });
    await la.locator('[role="dialog"]').filter({ hasText: /Invalid or disallowed library URL/i }).waitFor({ timeout: 10000 });
    await la.keyboard.press("Escape");
    await la.locator('[role="dialog"]').waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  } finally {
    expectImportError = null;
  }
  assert.equal((await getCloudLib(la)).body.libraryItems.length, 3, "disallowed #addLibrary= URL must be rejected");
  results.libraryUrlImport = true;

  // 31. User-switch isolation & Sign-out local cleanup (cloud preserved).
  step("31. Library user-switch isolation & sign-out cleanup");
  const swCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const sw = await swCtx.newPage();
  sw.on("pageerror", (e) => errors.push(`SW: ${e.message}`));
  await sw.goto(BASE + "/");
  await sw.waitForSelector("canvas", { timeout: 20000 });
  await sw.waitForTimeout(800);
  await seedIdbLibrary(sw, [makeLibItem("foreign-item", "Foreign Shape", 222)]);
  await sw.evaluate((legacy) => {
    localStorage.setItem("excalidraw-azure-library-sync", JSON.stringify({
      userId: "other-user-id",
      initialized: true,
      etag: '"0x1"',
      dirty: true,
      seq: 1,
      addedOrUpdatedIds: ["foreign-item"],
      deletedIds: [],
      pendingKeepalive: null,
    }));
    localStorage.setItem("excalidraw-library", legacy);
  }, JSON.stringify([makeLibItem("foreign-legacy", "Foreign Legacy", 240)]));
  await sw.reload();
  await sw.waitForSelector("canvas", { timeout: 20000 });
  await sw.waitForTimeout(1500);
  const afterSwitchIds = (await getCloudLib(sw)).body.libraryItems.map((i) => i.id).sort();
  assert.deepEqual(afterSwitchIds, ["lib-alpha", "lib-base", "lib-beta"], "foreign user's local and legacy library must be wiped, not uploaded");
  assert.equal(await sw.evaluate(() => localStorage.getItem("excalidraw-library")), null, "legacy key cleared on user switch");

  // Sign out: intercept /.auth/logout and verify local storage + IDB cleanup while server keeps cloud library.
  await sw.route("**/.auth/logout**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>logged out</body></html>" }));
  await sw.evaluate(() => localStorage.setItem("excalidraw-library", "legacy-should-clear"));
  await openDialog(sw);
  sw.once("dialog", (d) => d.accept());
  await sw.getByTestId("cloud-drawings-signout").click();
  await sw.waitForURL(/\.auth\/logout/, { timeout: 10000 });
  assert.equal(await sw.evaluate(() => localStorage.getItem("excalidraw-azure-library-sync")), null);
  assert.equal(await sw.evaluate(() => localStorage.getItem("excalidraw-azure-library-rev")), null);
  assert.equal(await sw.evaluate(() => localStorage.getItem("excalidraw-library")), null);
  assert.deepEqual(await readIdbLibrary(sw), [], "local IndexedDB library must be cleared on sign-out");
  // Check server library survived logout!
  const postLogoutServerIds = (await getCloudLib(la)).body.libraryItems.map((i) => i.id).sort();
  assert.deepEqual(postLogoutServerIds, ["lib-alpha", "lib-base", "lib-beta"], "cloud library must remain intact after sign-out");
  await swCtx.close();
  await laCtx.close();
  await lbCtx.close();
  results.libraryUserSwitchAndSignOut = true;

  // 32. Drawing thumbnails: auto-upload on save, live render in List & Grid, placeholder, duplicate copy, 304, delete cleanup.
  step("32. Drawing thumbnails lifecycle (List/Grid, placeholder, duplicate, 304, delete)");
  const tCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const t = await tCtx.newPage();
  t.on("pageerror", (e) => errors.push(`T: ${e.message}`));
  const thumbReqs = [];
  t.on("response", (res) => {
    const m = res.url().match(/\/api\/v2\/me\/drawings\/([^/?]+)\/thumbnail/);
    if (m) {
      thumbReqs.push({
        method: res.request().method(),
        id: m[1],
        status: res.status(),
        ifNoneMatch: res.request().headers()["if-none-match"] || "",
      });
    }
  });
  await t.goto(BASE + "/");
  await t.waitForSelector("canvas", { timeout: 20000 });
  await t.waitForTimeout(800);

  // Create a drawing without a thumbnail (placeholder test).
  const legacyDoc = await t.evaluate(async () => {
    const r = await fetch("/api/v2/me/drawings?name=Legacy+No+Thumb", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "excalidraw", version: 2, elements: [], appState: {}, files: {} }),
    });
    return r.json();
  });

  // Draw a visible shape, open My drawings, save as "Thumb Alpha" and keep dialog open to verify live seed update.
  await draw(t, 400, 300);
  await openDialog(t);
  await t.locator(".CloudDrawingsDialog__save input").fill("Thumb Alpha");
  await t.locator(".CloudDrawingsDialog__save button", { hasText: /Save to My drawings/i }).click();

  const thumbAlphaRow = t.locator('[data-testid="cloud-drawing-item"]').filter({ hasText: "Thumb Alpha" }).first();
  await thumbAlphaRow.waitFor({ timeout: 10000 });
  const thumbAlphaId = await thumbAlphaRow.getAttribute("data-drawing-id");
  const thumbAlphaImg = thumbAlphaRow.getByTestId("cloud-drawing-thumbnail-img");
  await thumbAlphaImg.waitFor({ timeout: 15000 });
  assert.ok(
    await thumbAlphaImg.evaluate((el) => el.complete && el.naturalWidth > 0),
    "Thumb Alpha image must render live with naturalWidth > 0",
  );
  assert.ok(
    thumbReqs.some((r) => r.method === "PUT" && r.id === thumbAlphaId && r.status === 200),
    "Saving drawing must PUT thumbnail and get 200",
  );

  // Legacy drawing without thumbnail displays clean placeholder.
  const legacyRow = t.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${legacyDoc.id}"]`);
  await legacyRow.getByTestId("cloud-drawing-thumbnail-placeholder").waitFor({ timeout: 10000 });
  assert.equal(await legacyRow.getByTestId("cloud-drawing-thumbnail-img").count(), 0);

  // Toggle Grid view & verify persistence across reopen.
  await t.getByTestId("cloud-drawings-view-grid").click();
  assert.equal(await t.getByTestId("cloud-drawings-view-grid").getAttribute("aria-pressed"), "true");
  await t.locator(".CloudDrawingsDialog__group-items--grid").first().waitFor({ timeout: 5000 });
  await thumbAlphaRow.getByTestId("cloud-drawing-thumbnail-img").waitFor({ timeout: 5000 });
  await closeDialog(t);
  await openDialog(t);
  assert.equal(await t.getByTestId("cloud-drawings-view-grid").getAttribute("aria-pressed"), "true", "Grid view preference persists");
  await t.getByTestId("cloud-drawings-view-list").click();
  assert.equal(await t.getByTestId("cloud-drawings-view-list").getAttribute("aria-pressed"), "true");

  // Duplicate copies thumbnail.
  const thumbAlphaById = t.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${thumbAlphaId}"]`);
  await thumbAlphaById.getByTestId("cloud-drawing-duplicate").click();
  const thumbDupRow = t.locator('[data-testid="cloud-drawing-item"]').filter({ hasText: "Thumb Alpha (copy)" }).first();
  await thumbDupRow.waitFor({ timeout: 10000 });
  const dupId = await thumbDupRow.getAttribute("data-drawing-id");
  await thumbDupRow.getByTestId("cloud-drawing-thumbnail-img").waitFor({ timeout: 10000 });
  assert.ok(
    thumbReqs.some((r) => r.method === "GET" && r.id === dupId && r.status === 200),
    "Duplicated drawing must have copied thumbnail",
  );

  // Rename changes drawing ETag while thumbnail stays identical -> conditional GET returns 304 Not Modified.
  thumbReqs.length = 0;
  await thumbAlphaById.locator(".CloudDrawingsDialog__item-action", { hasText: "Rename" }).click();
  const thumbRenameInput = thumbAlphaById.getByTestId("cloud-drawing-rename-input");
  await thumbRenameInput.fill("Thumb Alpha Renamed");
  await thumbRenameInput.press("Enter");
  const renamedRow = t.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${thumbAlphaId}"]`);
  await renamedRow.filter({ hasText: "Thumb Alpha Renamed" }).waitFor({ timeout: 10000 });
  await t.waitForTimeout(1000);
  assert.ok(
    thumbReqs.some((r) => r.method === "GET" && r.id === thumbAlphaId && r.status === 304 && r.ifNoneMatch.length > 0),
    `Expected 304 revalidation for ${thumbAlphaId}, got: ${JSON.stringify(thumbReqs)}`,
  );
  await renamedRow.getByTestId("cloud-drawing-thumbnail-img").waitFor({ timeout: 5000 });

  // Delete removes thumbnail blob (404 afterward).
  t.once("dialog", (d) => d.accept());
  await renamedRow.locator(".CloudDrawingsDialog__item-action--danger").click();
  await renamedRow.waitFor({ state: "detached", timeout: 10000 });
  // Delete removes thumbnail blob (bypass browser HTTP cache to assert server 404).
  const delStatus = await t.evaluate(async (id) => {
    const r = await fetch(`/api/v2/me/drawings/${id}/thumbnail`, { cache: "no-store" });
    return r.status;
  }, thumbAlphaId);
  assert.equal(delStatus, 404, "Deleted drawing thumbnail must return 404");

  // Clean up test drawings created in #32.
  await t.evaluate(async (ids) => {
    for (const id of ids) {
      await fetch(`/api/v2/me/drawings/${id}`, { method: "DELETE" });
    }
  }, [legacyDoc.id, dupId]);
  await tCtx.close();
  results.drawingThumbnailsLifecycle = true;

  // 33. Lazy thumbnail loading (IntersectionObserver) & mobile 375x812 check in List and Grid.
  step("33. Lazy thumbnail loading & mobile 375x812 check (List/Grid)");
  const lzCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const lz = await lzCtx.newPage();
  lz.on("pageerror", (e) => errors.push(`LZ: ${e.message}`));
  await lz.goto(BASE + "/");
  await lz.waitForSelector("canvas", { timeout: 20000 });

  // Valid 1x1 PNG (67 bytes).
  const onePxPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const seededIds = await lz.evaluate(async (b64) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const ids = [];
    for (let i = 1; i <= 18; i++) {
      const r = await fetch(`/api/v2/me/drawings?name=${encodeURIComponent(`Lazy ${String(i).padStart(2, "0")}`)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "excalidraw", version: 2, elements: [], appState: {}, files: {} }),
      });
      const d = await r.json();
      await fetch(`/api/v2/me/drawings/${d.id}/thumbnail`, {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: bin,
      });
      ids.push(d.id);
    }
    return ids;
  }, onePxPngB64);

  const lazyFetched = new Set();
  lz.on("request", (req) => {
    const m = req.url().match(/\/api\/v2\/me\/drawings\/([^/?]+)\/thumbnail/);
    if (m && req.method() === "GET") lazyFetched.add(m[1]);
  });
  await lz.reload();
  await lz.waitForSelector("canvas", { timeout: 20000 });
  await openDialog(lz);
  await lz.locator(".CloudDrawingsDialog__list--scroll").waitFor({ timeout: 10000 });
  await lz.waitForTimeout(1000);
  const initialFetchedCount = lazyFetched.size;
  assert.ok(initialFetchedCount > 0, "Visible top thumbnails must be fetched on open");
  assert.ok(
    initialFetchedCount < seededIds.length,
    `Expected lazy loading (< ${seededIds.length} fetched on open), got ${initialFetchedCount}`,
  );

  // Pick a drawing that was NOT fetched initially (regardless of timestamp tie-break order).
  const offscreenId = seededIds.find((id) => !lazyFetched.has(id));
  assert.ok(offscreenId, "Expected at least one seeded drawing to remain unfetched initially");

  // Scroll the unfetched drawing into view -> lazy fetch triggers and decoded image renders.
  const offscreenRow = lz.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${offscreenId}"]`);
  await offscreenRow.scrollIntoViewIfNeeded();
  await lz.waitForTimeout(1200);
  assert.ok(
    lazyFetched.has(offscreenId) && lazyFetched.size > initialFetchedCount,
    `Expected scrolling to fetch ${offscreenId} (before=${initialFetchedCount}, after=${lazyFetched.size})`,
  );
  const offscreenThumbImg = offscreenRow.getByTestId("cloud-drawing-thumbnail-img");
  await offscreenThumbImg.waitFor({ timeout: 10000 });
  assert.ok(
    await offscreenThumbImg.evaluate((el) => el.complete && el.naturalWidth > 0),
    "Scrolled-in thumbnail must finish decoding with naturalWidth > 0",
  );

  // Mobile 375x812 zero-overflow check in BOTH List and Grid views.
  await lz.setViewportSize({ width: 375, height: 812 });
  await lz.waitForTimeout(300);
  const listOverflow = await lz.evaluate(() => {
    const d = document.querySelector(".CloudDrawingsDialog");
    return d ? d.scrollWidth > d.clientWidth + 4 : false;
  });
  assert.equal(listOverflow, false, "List view with thumbnails must not overflow horizontally at 375x812");

  await lz.getByTestId("cloud-drawings-view-grid").click();
  await lz.locator(".CloudDrawingsDialog__group-items--grid").first().waitFor({ timeout: 5000 });
  await lz.waitForTimeout(300);
  const gridOverflow = await lz.evaluate(() => {
    const d = document.querySelector(".CloudDrawingsDialog");
    return d ? d.scrollWidth > d.clientWidth + 4 : false;
  });
  assert.equal(gridOverflow, false, "Grid view with thumbnails must not overflow horizontally at 375x812");

  // Clean up seeded lazy test drawings.
  await lz.evaluate(async (ids) => {
    for (const id of ids) {
      await fetch(`/api/v2/me/drawings/${id}`, { method: "DELETE" });
    }
  }, seededIds);
  await lzCtx.close();
  results.drawingThumbnailsLazyAndMobile = true;

  // 34. Cloud-synced editor preferences (Issue #21): 404 no-eager-PUT, two-context
  //     sync (dark theme, gridModeEnabled, default style), system auto-follow,
  //     cross-tab sync without ping-pong, active drawing preservation, 412 merge,
  //     and sign-out cleanup leaving cloud preferences intact.
  step("34. Cloud-synced editor preferences");
  const prefApiCalls = [];
  const pCtxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pA = await pCtxA.newPage();
  pA.on("pageerror", (e) => errors.push(`PrefA: ${e.message}`));
  pA.on("response", (r) => {
    if (r.url().includes("/api/v2/me/preferences")) {
      prefApiCalls.push(`${r.request().method()} ${r.status()}`);
    }
  });
  await pA.goto(BASE + "/");
  await pA.waitForSelector("canvas", { timeout: 20000 });
  await pA.waitForTimeout(1500);
  // Fresh user with 404 preferences must NOT eagerly PUT defaults on load.
  assert.ok(prefApiCalls.some((c) => c === "GET 404"), `Expected initial GET 404, got ${JSON.stringify(prefApiCalls)}`);
  assert.ok(!prefApiCalls.some((c) => c.startsWith("PUT ")), `Expected no eager PUT on 404, got ${JSON.stringify(prefApiCalls)}`);

  // Toggle dark theme (Alt+Shift+D) and grid visibility (Ctrl+').
  await pA.mouse.click(640, 450);
  await pA.keyboard.press("Alt+Shift+d");
  await pA.waitForFunction(() => localStorage.getItem("excalidraw-theme") === "dark", null, { timeout: 5000 });
  await pA.keyboard.press("Control+Quote");
  await pA.waitForFunction(
    () => {
      try { return JSON.parse(localStorage.getItem("excalidraw-state") || "{}").gridModeEnabled === true; } catch { return false; }
    },
    null,
    { timeout: 5000 },
  );
  // Wait for debounced PUT to succeed.
  let syncedPrefs = null;
  for (let i = 0; i < 40; i++) {
    syncedPrefs = await pA.evaluate(async () => {
      const r = await fetch("/api/v2/me/preferences", { cache: "no-store" });
      return { status: r.status, body: r.status === 200 ? await r.json() : null };
    });
    if (syncedPrefs.status === 200 && syncedPrefs.body?.themeMode === "dark" && syncedPrefs.body?.gridModeEnabled === true) {
      break;
    }
    await pA.waitForTimeout(250);
  }
  assert.equal(syncedPrefs?.status, 200, `Expected debounced PUT to create preferences, got ${JSON.stringify(syncedPrefs)}`);
  assert.equal(syncedPrefs?.body?.themeMode, "dark");
  assert.equal(syncedPrefs?.body?.gridModeEnabled, true);

  // Set a default stroke color via API PUT (making pA's ETag stale), then
  // verify frontend 412 conflict merge preserves BOTH pA's toggle and the
  // server's defaultElementStyles.
  const seededPref = await pA.evaluate(async () => {
    const g = await fetch("/api/v2/me/preferences", { cache: "no-store" });
    const etag = g.headers.get("etag");
    const cur = await g.json();
    const put = await fetch("/api/v2/me/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ ...cur, defaultElementStyles: { strokeColor: "#1971c2", opacity: 80 } }),
    });
    const stale = await fetch("/api/v2/me/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ themeMode: "light" }),
    });
    return { putStatus: put.status, staleStatus: stale.status };
  });
  assert.equal(seededPref.putStatus, 200);
  assert.equal(seededPref.staleStatus, 412);

  await pA.mouse.click(640, 450);
  await pA.keyboard.press("Control+Quote"); // gridModeEnabled -> false (triggers 412 -> refetch -> merge)
  let mergedPrefs = null;
  for (let i = 0; i < 40; i++) {
    mergedPrefs = await pA.evaluate(async () => (await fetch("/api/v2/me/preferences", { cache: "no-store" })).json());
    if (mergedPrefs.gridModeEnabled === false) break;
    await pA.waitForTimeout(250);
  }
  assert.equal(mergedPrefs?.gridModeEnabled, false, `Expected 412 merge to save gridModeEnabled=false, got ${JSON.stringify(mergedPrefs)}`);
  assert.equal(mergedPrefs?.defaultElementStyles?.strokeColor, "#1971c2", `Expected 412 merge to preserve strokeColor, got ${JSON.stringify(mergedPrefs)}`);
  assert.equal(mergedPrefs?.defaultElementStyles?.opacity, 80, `Expected 412 merge to preserve opacity, got ${JSON.stringify(mergedPrefs)}`);
  // Toggle gridModeEnabled back to true for Browser B check below.
  await pA.keyboard.press("Control+Quote");
  let reenabledPrefs = null;
  for (let i = 0; i < 40; i++) {
    reenabledPrefs = await pA.evaluate(async () => (await fetch("/api/v2/me/preferences", { cache: "no-store" })).json());
    if (reenabledPrefs.gridModeEnabled === true) break;
    await pA.waitForTimeout(250);
  }
  assert.equal(reenabledPrefs?.gridModeEnabled, true);

  // Browser B (fresh context) signs in and automatically adopts dark, grid, and strokeColor.
  const pCtxB = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" });
  const pB = await pCtxB.newPage();
  pB.on("pageerror", (e) => errors.push(`PrefB: ${e.message}`));
  await pB.goto(BASE + "/");
  await pB.waitForSelector("canvas", { timeout: 20000 });
  await pB.waitForFunction(() => document.querySelector(".excalidraw")?.classList.contains("theme--dark"), null, { timeout: 10000 });
  await pB.waitForFunction(
    () => {
      try {
        const s = JSON.parse(localStorage.getItem("excalidraw-state") || "{}");
        return s.gridModeEnabled === true && s.currentItemStrokeColor === "#1971c2" && s.currentItemOpacity === 80;
      } catch {
        return false;
      }
    },
    null,
    { timeout: 10000 },
  );

  // Switch themeMode to "system" on server & open fresh Browser C to test prefers-color-scheme auto-follow.
  await pA.evaluate(async () => {
    const g = await fetch("/api/v2/me/preferences", { cache: "no-store" });
    const etag = g.headers.get("etag");
    const cur = await g.json();
    await fetch("/api/v2/me/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ ...cur, themeMode: "system" }),
    });
  });
  const pCtxC = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" });
  const pC = await pCtxC.newPage();
  pC.on("pageerror", (e) => errors.push(`PrefC: ${e.message}`));
  await pC.goto(BASE + "/");
  await pC.waitForSelector("canvas", { timeout: 20000 });
  await pC.waitForFunction(
    () => localStorage.getItem("excalidraw-theme") === "system" && document.querySelector(".excalidraw")?.classList.contains("theme--dark"),
    null,
    { timeout: 10000 },
  );
  await pC.emulateMedia({ colorScheme: "light" });
  await pC.waitForFunction(
    () => !document.querySelector(".excalidraw")?.classList.contains("theme--dark"),
    null,
    { timeout: 5000 },
  );

  // Cross-tab sync: Tab B2 receives change made in Tab B1 without ping-pong PUTs.
  const pB2 = await pCtxB.newPage();
  let b2Puts = 0;
  let b2Gets = 0;
  pB2.on("pageerror", (e) => errors.push(`PrefB2: ${e.message}`));
  pB2.on("request", (req) => {
    if (req.url().includes("/api/v2/me/preferences")) {
      if (req.method() === "PUT") b2Puts += 1;
      if (req.method() === "GET") b2Gets += 1;
    }
  });
  await pB2.goto(BASE + "/");
  await pB2.waitForSelector("canvas", { timeout: 20000 });
  await pB2.waitForFunction(() => document.querySelector(".excalidraw")?.classList.contains("theme--dark"), null, { timeout: 10000 });
  await pB2.waitForTimeout(1000);
  const b2GetsBefore = b2Gets;
  await pB.mouse.click(640, 450);
  await pB.keyboard.press("Alt+Shift+d");
  await pB2.waitForFunction(
    () => !document.querySelector(".excalidraw")?.classList.contains("theme--dark"),
    null,
    { timeout: 10000 },
  );
  await pB2.waitForTimeout(1200);
  assert.ok(b2Gets > b2GetsBefore, `Expected cross-tab storage event to trigger GET in sibling tab (before=${b2GetsBefore}, after=${b2Gets})`);
  assert.equal(b2Puts, 0, `Cross-tab sync must not trigger ping-pong PUTs from sibling tab, got ${b2Puts}`);
  await pB2.close();

  // Sign-out clears local preference keys while cloud preferences remain on server.
  await pB.route("**/.auth/logout**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "signed-out" }));
  await openDialog(pB);
  await pB.getByTestId("cloud-drawings-signout").click();
  await pB.waitForURL("**/.auth/logout**", { timeout: 10000 });
  const localAfterSignOut = await pB.evaluate(() => ({
    theme: localStorage.getItem("excalidraw-theme"),
    sync: localStorage.getItem("excalidraw-azure-preferences-sync"),
    rev: localStorage.getItem("excalidraw-azure-preferences-rev"),
    state: localStorage.getItem("excalidraw-state"),
  }));
  assert.equal(localAfterSignOut.theme, null);
  assert.equal(localAfterSignOut.sync, null);
  assert.equal(localAfterSignOut.rev, null);
  if (localAfterSignOut.state) {
    const parsedState = JSON.parse(localAfterSignOut.state);
    assert.notEqual(parsedState.gridModeEnabled, true, "excalidraw-state must not retain signed-out user's gridModeEnabled");
    assert.notEqual(parsedState.currentItemStrokeColor, "#1971c2", "excalidraw-state must not retain signed-out user's strokeColor");
  }
  const serverAfterSignOut = await pA.evaluate(async () => (await fetch("/api/v2/me/preferences", { cache: "no-store" })).status);
  assert.equal(serverAfterSignOut, 200);

  // Shared-browser user-switch isolation: pre-seeded foreign userId + pendingPatch
  // must be wiped and never uploaded to the signed-in user's preferences.
  const pCtxSwitch = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let switchPuts = 0;
  const pSw = await pCtxSwitch.newPage();
  pSw.on("pageerror", (e) => errors.push(`PrefSw: ${e.message}`));
  pSw.on("request", (req) => {
    if (req.url().includes("/api/v2/me/preferences") && req.method() === "PUT") switchPuts += 1;
  });
  await pSw.addInitScript(() => {
    localStorage.setItem("excalidraw-theme", "dark");
    localStorage.setItem(
      "excalidraw-azure-preferences-sync",
      JSON.stringify({
        userId: "foreign-user-oid",
        initialized: true,
        etag: '"e1"',
        pendingPatch: { themeMode: "light" },
        seq: 5,
        pendingKeepalive: null,
      }),
    );
  });
  await pSw.goto(BASE + "/");
  await pSw.waitForSelector("canvas", { timeout: 20000 });
  await pSw.waitForFunction(() => {
    try {
      const m = JSON.parse(localStorage.getItem("excalidraw-azure-preferences-sync") || "null");
      return m && m.userId && m.userId !== "foreign-user-oid";
    } catch {
      return false;
    }
  }, null, { timeout: 10000 });
  await pSw.waitForTimeout(1200);
  const swMeta = await pSw.evaluate(() => JSON.parse(localStorage.getItem("excalidraw-azure-preferences-sync") || "null"));
  assert.equal(switchPuts, 0, `User switch must never upload foreign pendingPatch, got ${switchPuts} PUTs`);
  assert.deepEqual(swMeta.pendingPatch, {}, "User switch must wipe foreign pendingPatch");
  await pCtxSwitch.close();

  // Active-drawing preservation: opening a drawing with gridSize: 40 must NOT
  // overwrite cloud preferences.
  const gridDoc = await pA.evaluate(async () => {
    const res = await fetch("/api/v2/me/drawings?name=Pref%20Grid%20Doc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [{ id: "pref-grid-el", type: "rectangle", x: 10, y: 10, width: 100, height: 60, version: 1, versionNonce: 1, isDeleted: false, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, angle: 0, groupIds: [], frameId: null, roundness: null, seed: 1, boundElements: null, updated: 1, link: null, locked: false }],
        appState: { gridSize: 40 },
        files: {},
      }),
    });
    return res.json();
  });
  await openDialog(pA);
  await pA.locator(`[data-testid="cloud-drawing-item"][data-drawing-id="${gridDoc.id}"] .CloudDrawingsDialog__item-open`).click();
  await waitForTrigger(pA, /Pref Grid Doc/);
  await pA.waitForTimeout(1500);
  const prefsAfterOpen = await pA.evaluate(async () => (await fetch("/api/v2/me/preferences", { cache: "no-store" })).json());
  assert.notEqual(prefsAfterOpen.gridSize, 40, `Opening drawing with gridSize=40 must not overwrite cloud prefs: ${JSON.stringify(prefsAfterOpen)}`);
  await pA.evaluate(async (id) => { await fetch(`/api/v2/me/drawings/${id}`, { method: "DELETE" }); }, gridDoc.id);

  await pCtxC.close();
  await pCtxB.close();
  await pCtxA.close();
  results.cloudPreferences = true;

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
