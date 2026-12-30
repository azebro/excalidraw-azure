// E2E: built kitsteam frontend + our backend (Azurite) behind the local proxy.
import assert from "node:assert/strict";
import { launchBrowser } from "./browser.mjs";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:8099";
const browser = await launchBrowser();
// Fail instead of hanging forever if a selector or socket stalls.
const watchdog = setTimeout(() => {
  console.error("E2E watchdog: no completion after 5 minutes");
  process.exit(2);
}, 5 * 60 * 1000);
watchdog.unref();

const results = {};
const errors = [];
const api = [];
const wsEvents = {};
const openPages = [];

const countEls = (p) =>
  p.evaluate(() => {
    const raw = localStorage.getItem("excalidraw");
    return raw ? JSON.parse(raw).filter((e) => !e.isDeleted).length : -1;
  });

const waitForElements = async (p, minCount, timeout = 20000) => {
  await p.waitForFunction(
    (min) => {
      const raw = localStorage.getItem("excalidraw");
      return Boolean(raw && JSON.parse(raw).filter((e) => !e.isDeleted).length >= min);
    },
    minCount,
    { timeout },
  );
  return countEls(p);
};

async function newPage(who, viewport = { width: 1280, height: 900 }) {
  const ctx = await browser.newContext({ viewport, serviceWorkers: who === "A" ? "allow" : "block" });
  const p = await ctx.newPage();
  openPages.push({ who, page: p });
  p.on("response", (r) => {
    if (r.url().includes("/api/v2/")) {
      api.push(`${who} ${r.request().method()} ${new URL(r.url()).pathname.replace(/[0-9a-f]{10,}/g, "<id>")} ${r.status()}`);
    }
  });
  p.on("pageerror", (e) => errors.push(`${who}: ${e.message}`));
  p.on("websocket", (ws) => {
    ws.on("framereceived", (f) => {
      const s = typeof f.payload === "string" ? f.payload : "";
      const m = s.match(/^\d+\["([a-z-]+)"/) || s.match(/^\d+-\["([a-z-]+)"/);
      if (m) wsEvents[`${who}:${m[1]}`] = (wsEvents[`${who}:${m[1]}`] ?? 0) + 1;
    });
  });
  return p;
}

async function dismissNameDialog(p) {
  // Joining a room may prompt for a username.
  const btn = p.getByRole("button", { name: /join|enter|start/i });
  if (await btn.count()) await btn.first().click().catch(() => {});
}

try {
  const a = await newPage("A");
  await a.goto(BASE + "/");
  await a.waitForSelector("canvas", { timeout: 20000 });
  results.landingPageGone = (await a.getByText("Zeichnung erstellen").count()) === 0;
  assert.equal(results.landingPageGone, true, "kitsteam landing page should be removed");
  await a.waitForTimeout(2000);
  results.serviceWorkerRegistrations = await a.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);
  assert.equal(results.serviceWorkerRegistrations, 0, "PWA service worker must stay unregistered");

  await a.keyboard.press("r");
  await a.mouse.move(400, 300);
  await a.mouse.down();
  await a.mouse.move(650, 480, { steps: 10 });
  await a.mouse.up();
  await a.keyboard.press("Escape");
  results.aElementsDrawn = await waitForElements(a, 1, 10000);
  assert.ok(results.aElementsDrawn >= 1, "expected at least 1 drawn element on page A");

  // ---- Export to link (scenes API) ----
  await a.locator("button.collab-button").first().click();
  await a.getByRole("button", { name: "Export to Link" }).click();
  const linkInput = a.locator('input[value*="#json="]');
  await linkInput.waitFor({ timeout: 15000 });
  results.shareLink = await linkInput.inputValue();
  await a.keyboard.press("Escape");

  const c = await newPage("C");
  await c.goto(results.shareLink);
  await c.waitForSelector("canvas", { timeout: 20000 });
  results.shareLinkOpenedElements = await waitForElements(c, 1, 20000);
  assert.ok(results.shareLinkOpenedElements >= 1, "share link should restore drawn elements");

  // ---- Live collaboration (socket.io + rooms API) ----
  await a.locator("button.collab-button").first().click();
  await a.getByRole("button", { name: "Start session" }).click();
  const roomInput = a.locator('input[value*="#room="]');
  await roomInput.waitFor({ timeout: 15000 });
  results.roomLink = await roomInput.inputValue();
  await a.keyboard.press("Escape");

  const b = await newPage("B");
  await b.goto(results.roomLink);
  await b.waitForSelector("canvas", { timeout: 20000 });
  await dismissNameDialog(b);
  results.bElementsAfterJoin = await waitForElements(b, 1, 20000);
  assert.ok(results.bElementsAfterJoin >= 1, "peer B should receive initial room state");

  await a.waitForTimeout(1000);
  await a.mouse.click(1150, 750);
  await a.keyboard.press("o");
  await a.waitForTimeout(300);
  await a.mouse.move(800, 250);
  await a.mouse.down();
  await a.waitForTimeout(100);
  await a.mouse.move(1000, 420, { steps: 15 });
  await a.waitForTimeout(100);
  await a.mouse.up();
  await a.keyboard.press("Escape");
  results.bElementsAfterLiveDrawByA = await waitForElements(b, 2, 20000);
  assert.ok(results.bElementsAfterLiveDrawByA >= 2, "peer B should receive live draw from A");

  // Wait for periodic room save, then a brand-new joiner loads from storage.
  await a.waitForTimeout(6000);
  const d = await newPage("D");
  await d.goto(results.roomLink);
  await d.waitForSelector("canvas", { timeout: 20000 });
  await dismissNameDialog(d);
  results.freshJoinerElements = await waitForElements(d, 2, 25000);
  assert.ok(results.freshJoinerElements >= 2, "late joiner D should load persisted room state");

  await a.screenshot({ path: "e2e-a.png" });
  await b.screenshot({ path: "e2e-b.png" });
  await d.screenshot({ path: "e2e-d.png" });
} catch (err) {
  results.failure = String(err?.stack ?? err);
  for (const { who, page } of openPages) {
    if (!page.isClosed()) {
      await page.screenshot({ path: `e2e-fail-${who}.png`, timeout: 10000 }).catch(() => {});
    }
  }
} finally {
  results.apiCalls = [...new Set(api)];
  results.pageErrors = errors;
  results.wsEvents = wsEvents;
  await browser.close();
}
console.log(JSON.stringify(results, null, 2));
if (results.failure || errors.length) process.exit(1);
