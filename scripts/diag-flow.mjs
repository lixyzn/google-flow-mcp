import fs from "node:fs";
import path from "node:path";
import { closeBrowser, DEFAULT_OUTPUT_DIR, FLOW_URL, getFlowPage } from "../src/browser.js";
import { getPageSummary } from "../src/flow.js";

async function main() {
  const out = path.resolve(DEFAULT_OUTPUT_DIR, "diag");
  fs.mkdirSync(out, { recursive: true });
  try {
    const { page, mode } = await getFlowPage({ headless: true });
    console.log("MODE", mode);
    console.log("URL_AFTER_GET", page.url());

    // Report CDP reachability directly
    try {
      const res = await fetch("http://127.0.0.1:9222/json/version");
      console.log("CDP_HTTP", res.ok, res.status);
    } catch (e) {
      console.log("CDP_HTTP_ERROR", e?.message || String(e));
    }

    await page.goto(FLOW_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
    console.log("URL_AFTER_GOTO", page.url());

    for (const wait of [0, 3000, 8000]) {
      if (wait) await page.waitForTimeout(wait);
      const info = await page.evaluate(() => {
        const all = document.querySelectorAll("*").length;
        const body = document.body;
        const cs = body ? getComputedStyle(body) : null;
        return {
          domNodes: all,
          bodyChildren: body ? body.children.length : 0,
          bodyBg: cs?.backgroundColor,
          bodyText: (body?.innerText || "").slice(0, 120).replace(/\s+/g, " "),
          readyState: document.readyState,
          canvasCount: document.querySelectorAll("canvas").length,
          iframeCount: document.querySelectorAll("iframe").length,
        };
      });
      const shot = path.join(out, `t${wait}.png`);
      await page.screenshot({ path: shot });
      const size = fs.statSync(shot).size;
      console.log(`WAIT_${wait}`, JSON.stringify(info), "shotBytes", size);
    }

    console.log("SUMMARY", JSON.stringify(await getPageSummary(page)));
  } catch (err) {
    console.error("ERR", err?.stack || err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
  }
}

main();
