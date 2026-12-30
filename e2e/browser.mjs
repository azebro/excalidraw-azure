// Shared Playwright browser launcher for E2E scripts.
// Respects E2E_BROWSER_CHANNEL ("chromium", "msedge", "chrome", etc.);
// when unset, tries Playwright's bundled Chromium first and falls back to
// installed Edge or Chrome so E2E runs on Linux/CI, macOS, and Windows.
import { chromium } from "playwright-core";

function firstLine(err) {
  return String(err?.message ?? err).split(/\r?\n/, 1)[0];
}

export async function launchBrowser() {
  const requested = process.env.E2E_BROWSER_CHANNEL?.trim();
  if (requested) {
    const isBundled = requested.toLowerCase() === "chromium";
    const opts = isBundled ? { headless: true } : { channel: requested, headless: true };
    const browser = await chromium.launch(opts);
    console.error(`[e2e] launched ${isBundled ? "bundled chromium" : `channel:${requested}`}`);
    return browser;
  }

  const candidates = [
    { label: "bundled chromium", opts: { headless: true } },
    { label: "channel:msedge", opts: { channel: "msedge", headless: true } },
    { label: "channel:chrome", opts: { channel: "chrome", headless: true } },
  ];
  const failures = [];
  for (const { label, opts } of candidates) {
    try {
      const browser = await chromium.launch(opts);
      console.error(`[e2e] launched ${label}`);
      return browser;
    } catch (err) {
      failures.push(`  - ${label}: ${firstLine(err)}`);
    }
  }
  throw new Error(
    "Could not launch any Chromium-based browser for E2E:\n" +
      failures.join("\n") +
      "\nInstall Playwright Chromium (`npx playwright-core install chromium`, plus `install-deps chromium` on Linux) " +
      "or set E2E_BROWSER_CHANNEL (e.g. msedge, chrome).",
  );
}
