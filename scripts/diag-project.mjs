import fs from "node:fs";
import path from "node:path";
import { closeBrowser, DEFAULT_OUTPUT_DIR, getFlowPage } from "../src/browser.js";
import { findPromptInput } from "../src/flow.js";

async function dumpTextboxes(page, label) {
  const info = await page.evaluate(() => {
    const out = [];
    const nodes = document.querySelectorAll(
      'textarea, input, [role="textbox"], [contenteditable="true"]'
    );
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      out.push({
        tag: el.tagName,
        role: el.getAttribute("role") || "",
        aria: (el.getAttribute("aria-label") || "").slice(0, 70),
        ph: (el.getAttribute("placeholder") || "").slice(0, 50),
        contenteditable: el.getAttribute("contenteditable"),
        x: Math.round(r.x),
        y: Math.round(r.y),
        w: Math.round(r.width),
        h: Math.round(r.height),
        visible: r.width > 0 && r.height > 0,
      });
    }
    return out;
  });
  console.log(`--- ${label} textboxes (${info.length}) ---`);
  console.log(JSON.stringify(info, null, 2));
}

async function main() {
  const out = path.resolve(DEFAULT_OUTPUT_DIR, "diag2");
  fs.mkdirSync(out, { recursive: true });
  try {
    const { page } = await getFlowPage({ headless: true });
    await page.goto("https://labs.google/fx/tools/flow", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    await page.screenshot({ path: path.join(out, "1-dashboard.png") });
    console.log("URL", page.url());

    const btn = page.locator('button:has-text("Novo projeto"), button:has-text("New project")').first();
    console.log("btn visible:", await btn.isVisible().catch(() => false));
    console.log("btn count:", await page.locator('button:has-text("Novo projeto"), button:has-text("New project")').count());

    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 5000 });
      await page.waitForTimeout(5000);
      await page.screenshot({ path: path.join(out, "2-project.png") });
      console.log("URL after click", page.url());
      await dumpTextboxes(page, "after click");
      const found = await findPromptInput(page);
      console.log("findPromptInput ->", found ? "FOUND" : "NULL");
    }
  } catch (err) {
    console.error("ERR", err?.stack || err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
  }
}

main();
