import fs from "node:fs";
import path from "node:path";
import { closeBrowser, DEFAULT_OUTPUT_DIR, getFlowPage } from "../src/browser.js";
import { configureGenerationSettings, findPromptInput } from "../src/flow.js";

async function overlayState(page, label) {
  const s = await page.evaluate(() => {
    const backdrops = Array.from(document.querySelectorAll(".cdk-overlay-backdrop"));
    const containers = Array.from(document.querySelectorAll(".cdk-overlay-container"));
    return {
      backdrops: backdrops.length,
      showing: backdrops.filter((b) => b.className.includes("backdrop-showing")).length,
      containers: containers.length,
      visibleText: (document.body?.innerText || "").slice(0, 200).replace(/\s+/g, " "),
    };
  });
  console.log(label, JSON.stringify(s));
}

async function main() {
  const out = path.resolve(DEFAULT_OUTPUT_DIR, "diag3");
  fs.mkdirSync(out, { recursive: true });
  try {
    const { page } = await getFlowPage({ headless: true });
    await page.goto("https://labs.google/fx/tools/flow", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);

    const btn = page.locator('button:has-text("Novo projeto"), button:has-text("New project")').first();
    await btn.click({ timeout: 5000 });
    await page.waitForURL(/\/project\//, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(5000);

    await overlayState(page, "BEFORE_CONFIG");

    const res = await configureGenerationSettings(page, { aspectRatio: "1:1", count: 1 });
    console.log("CONFIG_RESULT", JSON.stringify(res));
    await overlayState(page, "AFTER_CONFIG");
    await page.screenshot({ path: path.join(out, "after-config.png") });

    // Try Escape to dismiss
    await page.keyboard.press("Escape");
    await page.waitForTimeout(800);
    await overlayState(page, "AFTER_ESCAPE");

    const found = await findPromptInput(page);
    console.log("promptInput", found ? "FOUND" : "NULL");
    if (found) {
      await found.click({ timeout: 5000 }).catch((e) => console.log("CLICK_FAIL", e.message.slice(0, 120)));
      console.log("click ok");
    }
    await page.screenshot({ path: path.join(out, "after-click.png") });
  } catch (err) {
    console.error("ERR", err?.stack || err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
  }
}

main();
