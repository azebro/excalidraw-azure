// E2E: built kitsteam frontend + our backend (Azurite) behind the local proxy.
import { chromium } from "playwright-core";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:8099";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = {};
const errors = [];
const api = [];
const wsEvents = {};
const countEls = (p) => p.evaluate(() => {
  const raw = localStorage.getItem("excalidraw");
  return raw ? JSON.parse(raw).filter((e) => !e.isDeleted).length : -1;
});
async function newPage(who, viewport = { width: 1280, height: 900 }) {
  const ctx = await browser.newContext({ viewport, serviceWorkers: who === "A" ? "allow" : "block" });
  const p = await ctx.newPage();
  p.on("response", (r) => {
    if (r.url().includes("/api/v2/")) api.push(`${who} ${r.request().method()} ${new URL(r.url()).pathname.replace(/[0-9a-f]{10,}/g, "<id>")} ${r.status()}`);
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
  await a.waitForTimeout(3000);
  results.serviceWorkerRegistrations = await a.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length);

  await a.keyboard.press("r");
  await a.mouse.move(400, 300); await a.mouse.down(); await a.mouse.move(650, 480, { steps: 10 }); await a.mouse.up();
  await a.keyboard.press("Escape");
  await a.waitForTimeout(800);
  results.aElementsDrawn = await countEls(a);

  // ---- Export to link (scenes API) ----
  await a.locator("button.collab-button").first().click();
  await a.getByRole("button", { name: "Export to Link" }).click();
  const linkInput = a.locator('input[value*="#json="]');
  await linkInput.waitFor({ timeout: 15000 });
  results.shareLink = await linkInput.inputValue();
  await a.keyboard.press("Escape");

  const c = await newPage("C");
  await c.goto(results.shareLink);
  await c.waitForTimeout(4000);
  results.shareLinkOpenedElements = await countEls(c);

  // ---- Live collaboration (socket.io + rooms API) ----
  await a.locator("button.collab-button").first().click();
  await a.getByRole("button", { name: "Start session" }).click();
  const roomInput = a.locator('input[value*="#room="]');
  await roomInput.waitFor({ timeout: 15000 });
  results.roomLink = await roomInput.inputValue();
  await a.keyboard.press("Escape");

  const b = await newPage("B");
  await b.goto(results.roomLink);
  await b.waitForTimeout(3000);
  await dismissNameDialog(b);
  await b.waitForTimeout(2000);
  results.bElementsAfterJoin = await countEls(b);

  await a.waitForTimeout(1500);
  await a.mouse.click(1150, 750);
  await a.keyboard.press("o");
  await a.waitForTimeout(300);
  await a.mouse.move(800, 250); await a.mouse.down(); await a.waitForTimeout(100); await a.mouse.move(1000, 420, { steps: 15 }); await a.waitForTimeout(100); await a.mouse.up();
  await a.keyboard.press("Escape");
  await a.waitForTimeout(4000);
  results.bElementsAfterLiveDrawByA = await countEls(b);

  // Wait for periodic room save, then a brand-new joiner loads from storage
  await a.waitForTimeout(8000);
  const d = await newPage("D");
  await d.goto(results.roomLink);
  await d.waitForTimeout(6000);
  results.freshJoinerElements = await countEls(d);

  await a.screenshot({ path: "e2e-a.png" }); await d.screenshot({ path: "e2e-d.png" });
  await b.screenshot({ path: "e2e-b.png" });
} catch (err) {
  results.failure = String(err?.message ?? err);
} finally {
  results.apiCalls = [...new Set(api)];
  results.pageErrors = errors;
  results.wsEvents = wsEvents;
  await browser.close();
}
console.log(JSON.stringify(results, null, 2));
