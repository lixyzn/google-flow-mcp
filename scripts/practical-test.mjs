import path from "node:path";
import { closeBrowser, DEFAULT_OUTPUT_DIR, getFlowPage } from "../src/browser.js";
import { configureGenerationSettings, generateFlowImage, getPageSummary } from "../src/flow.js";

async function main() {
  const outputDir = path.resolve(DEFAULT_OUTPUT_DIR, "practical-test");
  try {
    const { page } = await getFlowPage({ headless: true });
    const before = await getPageSummary(page);
    console.log("BEFORE", JSON.stringify(before));

    const result = await generateFlowImage(page, {
      prompt: "A minimalist red fox mascot logo on white background, clean vector style",
      outputDir,
      timeoutMs: 180000,
      aspectRatio: "1:1",
      count: 1,
    });

    console.log("RESULT", JSON.stringify(result));
    const after = await getPageSummary(page);
    console.log("AFTER", JSON.stringify(after));

    if (!result.ok) process.exitCode = 1;
  } catch (err) {
    console.error("ERR", err?.stack || err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await closeBrowser().catch(() => {});
  }
}

main();