import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { closeBrowser, DEFAULT_OUTPUT_DIR, FLOW_URL, getFlowPage } from "./browser.js";
import {
  configureGenerationSettings,
  deleteOldProjects,
  downloadFlowMedia,
  findPromptInput,
  generateFlowImage,
  getPageSummary,
  inspectFlowPage,
  runBrowserAction,
  uploadReferenceImages,
} from "./flow.js";

const server = new McpServer({
  name: "google-flow-mcp",
  version: "1.3.0",
});

function jsonResult(data, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

server.tool(
  "flow_open",
  "Open Google Flow in a browser session (via CDP if Chrome remote debugging is active on FLOW_CDP_URL, otherwise via a persistent Playwright profile). Defaults to headless mode to avoid stealing focus; set headless=false for visible/login/debug flows.",
  {
    url: z
      .string()
      .optional()
      .describe("Optional Flow URL. Defaults to https://labs.google/fx/tools/flow"),
    headless: z
      .boolean()
      .optional()
      .describe("Override browser visibility for the persistent Playwright session. Default: true (headless). Ignored when attached to an existing Chrome via CDP."),
  },
  async ({ url, headless }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: true, targetUrl: url, headless });
      const summary = await getPageSummary(page);
      return jsonResult({ ok: true, mode, ...summary });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_status",
  "Check whether Google Flow is open, logged in, inside a project, active model/aspect-ratio/count pill, and visible image count.",
  {
    openIfNeeded: z
      .boolean()
      .optional()
      .describe("If true, navigates to Flow if not already open. Defaults to false."),
  },
  async ({ openIfNeeded }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: Boolean(openIfNeeded) });
      const summary = await getPageSummary(page);
      const promptInput = await findPromptInput(page);
      return jsonResult({
        ok: true,
        mode,
        ...summary,
        hasPromptInput: Boolean(promptInput),
      });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_inspect",
  "Inspect the current Google Flow page and return visible buttons, inputs, and textareas. Useful for debugging when the UI changes.",
  {},
  async () => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: false });
      const info = await inspectFlowPage(page);
      return jsonResult({ ok: true, mode, ...info });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_wait_for_login",
  "Wait until the user completes Google login in the browser window, then report Flow status. Defaults to headless=false so the user can see the login page.",
  {
    waitMs: z
      .number()
      .int()
      .optional()
      .describe("Tempo maximo de espera em ms (padrao 300000 = 5 minutos)."),
    headless: z
      .boolean()
      .optional()
      .describe("Override browser visibility. Defaults to false for login flows."),
  },
  async ({ waitMs, headless }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: true, headless: typeof headless === "boolean" ? headless : false });
      const deadline = Date.now() + (waitMs || 300000);
      let summary = await getPageSummary(page);
      let ready = false;
      while (Date.now() < deadline) {
        summary = await getPageSummary(page);
        const promptInput = await findPromptInput(page);
        if (!summary.requiresLogin && promptInput) {
          ready = true;
          break;
        }
        await page.waitForTimeout(2000);
      }
      return jsonResult({
        ok: ready,
        mode,
        ready,
        ...summary,
        message: ready
          ? "Login detectado e Flow pronto para uso."
          : "Tempo esgotado aguardando login no Google Flow.",
      });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_generate_image",
  "All-in-one tool to generate and save image(s) in Google Flow. Automatically opens/creates a project, configures model, aspect ratio, resolution, count, reasoning, uploads reference images, generates, and saves files locally.",
  {
    prompt: z.string().min(1).describe("The text prompt describing the image to generate."),
    model: z
      .string()
      .optional()
      .describe("Optional model name, e.g. 'Nano Banana 3', 'Nano Banana 2.1', 'Nano Banana 2 Lite'."),
    aspectRatio: z
      .string()
      .optional()
      .describe("Aspect ratio (e.g. 1:1, 16:9, 9:16, 4:3, 3:4, 21:9, 3:2, 2:3, 4:5, 5:4, 4:1, 1:4, 8:1, 1:8) or alias (landscape, portrait, square, cinema, stories, instagram, banner)."),
    resolution: z
      .enum(["1K", "2K", "4K"])
      .optional()
      .describe("Target resolution: 1K or 2K in generation settings; 4K automatically triggers full-res download."),
    count: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("Number of variations to generate per prompt (1-4)."),
    reasoning: z
      .enum(["Baixo", "Médio", "Alto", "Low", "Medium", "High"])
      .optional()
      .describe("Reasoning level (Baixo/Low, Médio/Medium, Alto/High)."),
    projectUrl: z
      .string()
      .optional()
      .describe("Optional existing Google Flow project URL to reuse instead of creating a new project."),
    referenceImages: z
      .array(z.string().min(1))
      .max(4)
      .optional()
      .describe("Optional local file paths to upload as reference images before generating."),
    downloadFullRes: z
      .boolean()
      .optional()
      .describe("If true (or if resolution is 4K), uses Flow's full-resolution download menu for each generated image."),
    filenamePrefix: z
      .string()
      .optional()
      .describe("Optional custom filename prefix for saved images."),
    outputDir: z
      .string()
      .optional()
      .describe("Directory where generated images will be saved. Defaults to ./output inside google-flow-mcp."),
    timeoutMs: z
      .number()
      .int()
      .min(10000)
      .max(300000)
      .optional()
      .describe("Maximum time in milliseconds to wait for image generation. Defaults to 120000."),
    headless: z
      .boolean()
      .optional()
      .describe("Override browser visibility. Defaults to FLOW_HEADLESS env or true (headless)."),
  },
  async ({
    prompt,
    model,
    aspectRatio,
    resolution,
    count,
    reasoning,
    projectUrl,
    referenceImages,
    downloadFullRes,
    filenamePrefix,
    outputDir,
    timeoutMs,
    headless,
  }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: true, targetUrl: projectUrl, headless });
      const result = await generateFlowImage(page, {
        prompt,
        model,
        aspectRatio,
        resolution,
        count,
        reasoning,
        projectUrl,
        referenceImages: referenceImages || [],
        downloadFullRes: Boolean(downloadFullRes),
        filenamePrefix,
        outputDir: outputDir || DEFAULT_OUTPUT_DIR,
        timeoutMs: timeoutMs || 120000,
      });
      return jsonResult({ mode, ...result }, !result.ok);
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_upload_reference",
  "Upload one or more local reference images into the current Google Flow project (useful before generating with image references).",
  {
    files: z
      .array(z.string().min(1))
      .min(1)
      .max(8)
      .describe("Absolute or relative local file paths to upload as references."),
  },
  async ({ files }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: false });
      const result = await uploadReferenceImages(page, files);
      return jsonResult({ mode, ...result }, !result.ok);
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_download",
  "Download a generated image from Google Flow in 1K, 2K, or 4K resolution directly to a target directory with proper filename and extension.",
  {
    resolution: z
      .enum(["1K", "2K", "4K"])
      .optional()
      .describe("Download resolution (1K, 2K, or 4K). Defaults to 1K."),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Index of the image on the page to download (0-based). Defaults to 0 (first/most recent)."),
    outputDir: z
      .string()
      .optional()
      .describe("Directory where the image will be saved. Defaults to ./output inside google-flow-mcp."),
    filename: z
      .string()
      .optional()
      .describe("Optional custom filename (without extension). Defaults to flow-download-{timestamp}."),
  },
  async ({ resolution, index, outputDir, filename }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: false });
      const result = await downloadFlowMedia(page, {
        resolution: resolution || "1K",
        index: index ?? 0,
        outputDir: outputDir || DEFAULT_OUTPUT_DIR,
        filename,
      });
      return jsonResult({ mode, ...result }, !result.ok);
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_browser_action",
  "Run a low-level browser action in the Flow tab (click text, click selector, fill, press key, wait, screenshot).",
  {
    action: z.enum([
      "click_text",
      "click_selector",
      "fill",
      "press_key",
      "wait",
      "screenshot",
    ]),
    selector: z.string().optional().describe("CSS/Playwright selector (for click_selector, fill)."),
    text: z.string().optional().describe("Text to click or fill."),
    key: z.string().optional().describe("Keyboard key to press (e.g. Enter, Escape)."),
    waitMs: z.number().int().optional().describe("Milliseconds to wait (for wait action)."),
    screenshotPath: z.string().optional().describe("Output path (for screenshot action)."),
  },
  async (params) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: false });
      const result = await runBrowserAction(page, params);
      return jsonResult({ mode, ...result });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_list_outputs",
  "List generated images saved in the local output directory.",
  {
    outputDir: z
      .string()
      .optional()
      .describe("Directory to list. Defaults to ./output inside google-flow-mcp."),
  },
  async ({ outputDir }) => {
    try {
      const dir = outputDir || DEFAULT_OUTPUT_DIR;
      if (!fs.existsSync(dir)) {
        return jsonResult({ ok: true, outputDir: dir, files: [] });
      }
      const files = fs
        .readdirSync(dir)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .map((f) => {
          const full = path.join(dir, f);
          const stat = fs.statSync(full);
          return { name: f, path: full, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
        })
        .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
      return jsonResult({ ok: true, outputDir: dir, files });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_configure_settings",
  "Configure Flow generation settings (model, aspect ratio, resolution 1K/2K, output count 1-4, reasoning) without generating.",
  {
    model: z
      .string()
      .optional()
      .describe("Model name, e.g. 'Nano Banana 3', 'Nano Banana 2.1', 'Nano Banana 2 Lite'."),
    aspectRatio: z
      .string()
      .optional()
      .describe("Target aspect ratio (e.g. 1:1, 16:9, 9:16, 4:3, 3:4, 21:9, 3:2, 2:3, 4:5) or alias."),
    resolution: z
      .enum(["1K", "2K"])
      .optional()
      .describe("Target generation resolution (1K or 2K)."),
    count: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("Number of variations per prompt (1-4)."),
    reasoning: z
      .enum(["Baixo", "Médio", "Alto", "Low", "Medium", "High"])
      .optional()
      .describe("Reasoning level."),
  },
  async ({ model, aspectRatio, resolution, count, reasoning }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: true });
      const result = await configureGenerationSettings(page, {
        model,
        aspectRatio,
        resolution,
        count,
        reasoning,
      });
      return jsonResult({ ok: true, mode, ...result });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_delete_old_projects",
  "Bulk-delete old projects from the Google Flow dashboard while keeping the most recent ones.",
  {
    keepLatest: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe("Number of most recent projects to keep. Defaults to 5 (set 0 to delete all visible projects)."),
    maxDelete: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum number of projects to delete in one call. Defaults to 20."),
    dryRun: z
      .boolean()
      .optional()
      .describe("If true, only counts and reports how many projects would be deleted without deleting them."),
  },
  async ({ keepLatest, maxDelete, dryRun }) => {
    try {
      const { page, mode } = await getFlowPage({ navigateIfNeeded: true, targetUrl: FLOW_URL });
      const result = await deleteOldProjects(page, {
        flowUrl: FLOW_URL,
        keepLatest: keepLatest ?? 5,
        maxDelete: maxDelete ?? 20,
        dryRun: Boolean(dryRun),
      });
      return jsonResult({ mode, ...result }, !result.ok);
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

server.tool(
  "flow_close",
  "Close the MCP browser session (disconnects cleanly without closing your Chrome if connected via CDP).",
  {},
  async () => {
    try {
      const res = await closeBrowser();
      return jsonResult({ ok: true, ...res });
    } catch (error) {
      return jsonResult({ ok: false, error: error.message }, true);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("google-flow-mcp server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error in google-flow-mcp:", err);
  process.exit(1);
});
