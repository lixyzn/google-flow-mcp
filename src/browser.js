import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const FLOW_URL = process.env.FLOW_URL || "https://flow.google.com/";
export const CDP_URL = process.env.FLOW_CDP_URL || "http://127.0.0.1:9222";
export const PROFILE_DIR =
  process.env.FLOW_PROFILE_DIR || path.join(os.homedir(), ".google-flow-mcp-profile");
export const DEFAULT_OUTPUT_DIR =
  process.env.FLOW_OUTPUT_DIR || path.resolve(__dirname, "..", "output");
// Default to headless to avoid popping a visible browser during agent runs.
// Set FLOW_HEADLESS=false to force visible, or pass headless per tool call.
export const DEFAULT_HEADLESS = process.env.FLOW_HEADLESS !== "false";

let browserInstance = null;
let contextInstance = null;
let connectionMode = null; // "cdp" | "persistent"
let currentHeadless = null;
let activePage = null;

async function isCdpAvailable(cdpUrl) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300);
    const res = await fetch(`${cdpUrl.replace(/\/$/, "")}/json/version`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureBrowser({ headless } = {}) {
  const targetHeadless = typeof headless === "boolean" ? headless : DEFAULT_HEADLESS;

  if (contextInstance) {
    if (
      connectionMode === "persistent" &&
      typeof headless === "boolean" &&
      currentHeadless !== null &&
      currentHeadless !== targetHeadless
    ) {
      await closeBrowser();
    } else {
      try {
        // Verify context is still alive
        contextInstance.pages();
        return { context: contextInstance, mode: connectionMode };
      } catch {
        browserInstance = null;
        contextInstance = null;
        connectionMode = null;
        currentHeadless = null;
        activePage = null;
      }
    }
  }

  if (await isCdpAvailable(CDP_URL)) {
    browserInstance = await chromium.connectOverCDP(CDP_URL);
    const contexts = browserInstance.contexts();
    contextInstance = contexts[0] || (await browserInstance.newContext());
    connectionMode = "cdp";
    currentHeadless = false;
    return { context: contextInstance, mode: connectionMode };
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.mkdirSync(DEFAULT_OUTPUT_DIR, { recursive: true });
  const launchOpts = {
    headless: targetHeadless,
    acceptDownloads: true,
    downloadsPath: DEFAULT_OUTPUT_DIR,
    viewport: { width: 1440, height: 900 },
    args: ["--disable-blink-features=AutomationControlled"],
  };
  try {
    contextInstance = await chromium.launchPersistentContext(PROFILE_DIR, {
      ...launchOpts,
      channel: "chrome",
    });
  } catch (err) {
    if (/exitCode=21|Target page, context or browser has been closed/i.test(err?.message || "")) {
      throw new Error(
        `Chrome profile "${PROFILE_DIR}" is locked by another running Chrome/MCP process (exitCode=21). Close the other instance or start Chrome with --remote-debugging-port=9222.`
      );
    }
    if (!/not found|Executable doesn't exist|channel/i.test(err?.message || "")) {
      throw err;
    }
    contextInstance = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  }
  connectionMode = "persistent";
  currentHeadless = targetHeadless;
  return { context: contextInstance, mode: connectionMode };
}

export async function getFlowPage({ navigateIfNeeded = true, targetUrl = FLOW_URL, headless } = {}) {
  const { context, mode } = await ensureBrowser({ headless });

  if (activePage && !activePage.isClosed()) {
    if (navigateIfNeeded && targetUrl && !activePage.url().includes("labs.google") && !activePage.url().includes("flow.google")) {
      await activePage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
    }
    return { page: activePage, mode };
  }

  const pages = context.pages();
  const existing = pages.find((p) => {
    const u = p.url();
    return u.includes("labs.google") || u.includes("flow.google");
  });

  if (existing) {
    activePage = existing;
    await activePage.bringToFront();
    return { page: activePage, mode };
  }

  activePage = pages[0] && pages[0].url() === "about:blank" ? pages[0] : await context.newPage();
  if (navigateIfNeeded && targetUrl) {
    await activePage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  }
  await activePage.bringToFront();
  return { page: activePage, mode };
}

export async function closeBrowser() {
  const mode = connectionMode;
  if (connectionMode === "persistent" && contextInstance) {
    await contextInstance.close();
  } else if (connectionMode === "cdp" && browserInstance) {
    // Disconnect without killing the user's own Chrome process
    await browserInstance.close();
  }
  browserInstance = null;
  contextInstance = null;
  connectionMode = null;
  activePage = null;
  currentHeadless = null;
  return { closed: true, mode };
}
