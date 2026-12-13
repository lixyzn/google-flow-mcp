import { closeBrowser, getFlowPage } from "../src/browser.js";
import { getPageSummary } from "../src/flow.js";

async function main() {
  try {
    const { page, connectionMode, contextMode } = await getFlowPage();
    const summary = await getPageSummary(page);
    console.log(JSON.stringify({ ok: true, connectionMode, contextMode, summary }, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err?.message || String(err), stack: err?.stack }, null, 2));
    process.exitCode = 1;
  } finally {
    try { await closeBrowser(); } catch {}
  }
}

main();
