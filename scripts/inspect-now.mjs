import path from "node:path";
import { closeBrowser, DEFAULT_OUTPUT_DIR, getFlowPage } from "../src/browser.js";
import { inspectFlowPage } from "../src/flow.js";

async function main() {
  const out = path.resolve(DEFAULT_OUTPUT_DIR, "inspect-now");
  try {
    const { page } = await getFlowPage({ headless: true });
    const info = await inspectFlowPage(page, path.join(out, "page.png"));
    console.log(JSON.stringify(info, null, 2));
  } catch (err) {
    console.error("ERR", err?.stack || err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
  }
}

main();
