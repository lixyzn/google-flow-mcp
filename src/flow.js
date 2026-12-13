import fs from "node:fs";
import path from "node:path";

/**
 * Google Flow is a client-rendered SPA. After a navigation the document is
 * reachable but the app shell has not hydrated yet, so querying the DOM
 * immediately returns an empty (or pre-hydration) tree. Wait until the app
 * has actually rendered before any selector runs against it.
 */
export async function waitForFlowReady(page, { timeoutMs = 25000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;

  while (Date.now() < deadline) {
    const state = await page
      .evaluate(() => {
        const bodyText = document.body?.innerText || "";
        const hasTextbox = Boolean(
          document.querySelector('[role="textbox"], textarea, [contenteditable="true"]')
        );
        const hasNewProject = Array.from(document.querySelectorAll("button, a")).some((el) =>
          /novo projeto|new project/i.test(el.textContent || "")
        );
        return {
          domNodes: document.querySelectorAll("*").length,
          textLen: bodyText.trim().length,
          hasTextbox,
          hasNewProject,
        };
      })
      .catch(() => null);

    if (state && (state.hasTextbox || state.hasNewProject) && state.textLen > 40) {
      return { ready: true, state };
    }
    lastState = state;
    await page.waitForTimeout(150);
  }

  return { ready: false, state: lastState };
}

export async function getPageSummary(page) {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const isLoginUrl = /accounts\.google\.com|\/signin|ServiceLogin/i.test(url);
  const isLoginControl = await page
    .locator(
      'a:has-text("Fazer login"), a:has-text("Sign in"), button:has-text("Fazer login"), button:has-text("Sign in"), input[name="identifier"]'
    )
    .first()
    .isVisible()
    .catch(() => false);

  const settingsPill = await page
    .locator(
      'button[aria-label="Gatilho de configurações"], button[aria-label*="settings trigger" i]'
    )
    .first()
    .innerText()
    .then((t) => t.trim().replace(/\s+/g, " "))
    .catch(() => null);

  const imageCount = await collectLargeImageSources(page)
    .then((imgs) => imgs.length)
    .catch(() => 0);

  const flowAgentBtn = page
    .locator('button[aria-label="Agente do Flow"], button[aria-label*="Flow Agent" i]')
    .first();
  const flowAgentEnabled = (await flowAgentBtn.isVisible().catch(() => false))
    ? (await flowAgentBtn.getAttribute("aria-pressed").catch(() => null)) === "true"
    : null;

  return {
    url,
    title,
    requiresLogin: Boolean(isLoginUrl || isLoginControl),
    inProject: /\/project\//.test(url),
    activeSettings: settingsPill || null,
    flowAgentEnabled,
    visibleImageCount: imageCount,
  };
}

export async function inspectFlowPage(page, screenshotPath) {
  const summary = await getPageSummary(page);

  const controls = await page.evaluate(() => {
    const items = [];
    const elements = document.querySelectorAll(
      'button, a, textarea, input, [role="button"], [role="tab"], [role="textbox"], [contenteditable="true"]'
    );
    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const text = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
      const aria = el.getAttribute("aria-label") || "";
      const placeholder = el.getAttribute("placeholder") || "";
      const role = el.getAttribute("role") || el.tagName.toLowerCase();
      if (!text && !aria && !placeholder) continue;
      items.push({ role, text, aria, placeholder });
      if (items.length >= 60) break;
    }
    return items;
  });

  let savedScreenshot = null;
  if (screenshotPath) {
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: false });
    savedScreenshot = screenshotPath;
  }

  return {
    ...summary,
    controls,
    screenshotPath: savedScreenshot,
  };
}

/**
 * Google Flow has an "Agente do Flow" / "Flow Agent" toggle (`aria-pressed`)
 * next to the settings pill. When enabled, Flow's own agent takes over the
 * prompt instead of running direct generation. Ensure it is disabled before
 * configuring settings or typing a prompt.
 */
export async function ensureFlowAgentDisabled(page) {
  const btn = page
    .locator('button[aria-label="Agente do Flow"], button[aria-label*="Flow Agent" i]')
    .first();
  if (!(await btn.isVisible().catch(() => false))) {
    return { present: false, disabled: true };
  }

  const state = await btn
    .evaluate((el) => ({
      pressed: el.getAttribute("aria-pressed"),
      checked: el.getAttribute("aria-checked"),
      text: (el.innerText || "").trim(),
      hasCheckedClass: el.classList.contains("checked"),
    }))
    .catch(() => null);

  const isEnabled = Boolean(
    state &&
      (state.pressed === "true" ||
        state.checked === "true" ||
        state.hasCheckedClass ||
        state.text === "spark")
  );

  if (isEnabled) {
    await dismissOverlays(page);
    await btn.click({ timeout: 3000 }).catch(() => {});
    return { present: true, disabled: true, wasEnabled: true };
  }

  return { present: true, disabled: true, wasEnabled: false };
}

async function ensureImageMode(page) {
  // If Flow shows a mode selector (Images / Videos), try selecting Image mode
  const imageRadio = page.getByRole("radio", { name: /imagem|image/i }).first();
  if (await imageRadio.isVisible().catch(() => false)) {
    const checked = await imageRadio.getAttribute("aria-checked").catch(() => null);
    if (checked !== "true") {
      await imageRadio.click({ timeout: 3000 }).catch(() => {});
    }
    return true;
  }

  const imageTabCandidates = [
    page.getByRole("tab", { name: /image|imagem|imagens/i }),
    page.getByRole("button", { name: /^images?$|^imagens?$/i }),
    page.locator('[aria-label*="Image" i], [aria-label*="Imagem" i]'),
  ];

  for (const loc of imageTabCandidates) {
    const first = loc.first();
    if (await first.isVisible().catch(() => false)) {
      const selected = await first.getAttribute("aria-selected").catch(() => null);
      if (selected !== "true") {
        await first.click({ timeout: 3000 }).catch(() => {});
      }
      return true;
    }
  }
  return false;
}

/**
 * Angular CDK overlays (the settings popover) leave a transparent
 * `.cdk-overlay-backdrop` in the DOM. When it stays open it swallows every
 * pointer event, so any later click on the prompt input times out with
 * "backdrop intercepts pointer events". Dismiss any visible overlay.
 */
async function dismissOverlays(page, { attempts = 4 } = {}) {
  const backdropLoc = page.locator(".cdk-overlay-backdrop-showing");
  for (let i = 0; i < attempts; i++) {
    const showing = await backdropLoc.count().catch(() => 0);
    if (!showing) return true;

    await page.keyboard.press("Escape").catch(() => {});
    await backdropLoc.first().waitFor({ state: "detached", timeout: 400 }).catch(() => {});

    const stillShowing = await backdropLoc.count().catch(() => 0);
    if (!stillShowing) return true;

    // Fallback: click the backdrop itself, which closes CDK overlays.
    const backdrop = backdropLoc.first();
    if (await backdrop.isVisible().catch(() => false)) {
      await backdrop.click({ position: { x: 8, y: 8 }, force: true }).catch(() => {});
      await backdrop.waitFor({ state: "detached", timeout: 400 }).catch(() => {});
    }
  }

  const remaining = await backdropLoc.count().catch(() => 0);
  return remaining === 0;
}

async function clickFirstVisible(locator, { timeout = 3000, force = false } = {}) {
  const count = await locator.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const item = locator.nth(i);
    if (await item.isVisible().catch(() => false)) {
      await item.click({ timeout, force }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function openSettingsPanel(page) {
  const trigger = page
    .locator(
      'button[aria-label="Gatilho de configurações"], button[aria-label*="settings trigger" i]'
    )
    .first();

  const ratioDropdownVisible = await page
    .locator('button[aria-label^="Proporção"], button[aria-label^="Aspect ratio" i]')
    .first()
    .isVisible()
    .catch(() => false);
  const modelDropdownVisible = await page
    .locator('button[aria-label="Selecionar família de modelos"], button[aria-label*="model family" i]')
    .first()
    .isVisible()
    .catch(() => false);

  if (!ratioDropdownVisible && !modelDropdownVisible && (await trigger.isVisible().catch(() => false))) {
    await trigger.click({ timeout: 4000 }).catch(() => {});
    await page
      .locator('button[aria-label^="Proporção"], button[aria-label^="Aspect ratio" i], button[aria-label="Selecionar família de modelos"]')
      .first()
      .waitFor({ state: "visible", timeout: 2500 })
      .catch(() => {});
  }

  return trigger;
}

const VALID_RATIOS = new Set([
  "8:1",
  "4:1",
  "21:9",
  "16:9",
  "3:2",
  "4:3",
  "5:4",
  "1:8",
  "1:4",
  "9:16",
  "2:3",
  "3:4",
  "4:5",
  "1:1",
]);

function normalizeAspectRatio(value) {
  if (!value) return null;
  const raw = String(value).trim().toLowerCase();
  const v = raw.replace(/\s+/g, "");
  const compact = raw.replace(/[\s_\-]/g, "");
  const map = {
    "8:1": "8:1",
    "8x1": "8:1",
    "8/1": "8:1",
    bannerlargo: "8:1",
    widebanner: "8:1",
    "4:1": "4:1",
    "4x1": "4:1",
    "4/1": "4:1",
    panoramica: "4:1",
    panoramic: "4:1",
    "21:9": "21:9",
    "21x9": "21:9",
    "21/9": "21:9",
    cinema: "21:9",
    ultrawide: "21:9",
    "16:9": "16:9",
    "16x9": "16:9",
    "16/9": "16:9",
    "169": "16:9",
    landscape: "16:9",
    paisagem: "16:9",
    horizontal: "16:9",
    widescreen: "16:9",
    youtube: "16:9",
    "3:2": "3:2",
    "3x2": "3:2",
    "3/2": "3:2",
    foto: "3:2",
    photo: "3:2",
    "4:3": "4:3",
    "4x3": "4:3",
    "4/3": "4:3",
    "43": "4:3",
    tv: "4:3",
    "5:4": "5:4",
    "5x4": "5:4",
    "5/4": "5:4",
    "1:8": "1:8",
    "1x8": "1:8",
    "1/8": "1:8",
    "1:4": "1:4",
    "1x4": "1:4",
    "1/4": "1:4",
    banneralto: "1:4",
    "9:16": "9:16",
    "9x16": "9:16",
    "9/16": "9:16",
    "916": "9:16",
    portrait: "9:16",
    retrato: "9:16",
    vertical: "9:16",
    stories: "9:16",
    story: "9:16",
    reel: "9:16",
    reels: "9:16",
    tiktok: "9:16",
    "2:3": "2:3",
    "2x3": "2:3",
    "2/3": "2:3",
    poster: "2:3",
    "3:4": "3:4",
    "3x4": "3:4",
    "3/4": "3:4",
    "34": "3:4",
    "4:5": "4:5",
    "4x5": "4:5",
    "4/5": "4:5",
    instagram: "4:5",
    social: "4:5",
    "1:1": "1:1",
    "1x1": "1:1",
    "1/1": "1:1",
    "11": "1:1",
    square: "1:1",
    quadrado: "1:1",
    perfil: "1:1",
    profile: "1:1",
  };
  if (map[v]) return map[v];
  if (map[compact]) return map[compact];
  // Handle phrases like "16 por 9", "16 by 9"
  const m = raw.match(/(\d+)\s*(?:[:x\/]|por|by)\s*(\d+)/i);
  if (m) {
    const key = `${m[1]}:${m[2]}`;
    if (VALID_RATIOS.has(key)) return key;
  }
  return String(value).trim();
}

function normalizeReasoning(value) {
  if (!value) return null;
  const v = normalizeText(value);
  if (v === "baixo" || v === "low") return { pt: "Baixo", en: "Low" };
  if (v === "medio" || v === "medium") return { pt: "Médio", en: "Medium" };
  if (v === "alto" || v === "high") return { pt: "Alto", en: "High" };
  return { pt: String(value).trim(), en: String(value).trim() };
}

export async function configureGenerationSettings(
  page,
  { aspectRatio, count, reasoning, model, resolution } = {}
) {
  const normalizedRatio = normalizeAspectRatio(aspectRatio);
  const normalizedCount = count ? Math.max(1, Math.min(4, Number(count))) : null;
  const normalizedReasoning = normalizeReasoning(reasoning);
  const normalizedRes = resolution ? String(resolution).trim().toUpperCase() : null;
  const needsConfig = Boolean(
    normalizedRatio || normalizedCount || normalizedReasoning || model || normalizedRes
  );
  if (!needsConfig) return { configured: false };

  await ensureProjectOpen(page);
  await ensureFlowAgentDisabled(page);
  await openSettingsPanel(page);
  await ensureImageMode(page);

  const applied = {};

  if (model) {
    const modelTrigger = page
      .locator(
        'button[aria-label="Selecionar família de modelos"], button[aria-label*="model family" i]'
      )
      .first();
    if (await modelTrigger.isVisible().catch(() => false)) {
      await modelTrigger.click({ timeout: 3000 }).catch(() => {});
      const needle = String(model).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const menuItem = page
        .locator('[role="menuitem"], [role="option"], [role="menuitemradio"]')
        .filter({ hasText: new RegExp(needle, "i") })
        .first();
      if (await menuItem.isVisible({ timeout: 2500 }).catch(() => false)) {
        applied.model = (await menuItem.innerText().catch(() => model)).trim();
        await menuItem.click({ timeout: 3000 }).catch(() => {});
      } else {
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
  }

  if (normalizedRatio) {
    const ratioTrigger = page
      .locator('button[aria-label^="Proporção"], button[aria-label^="Aspect ratio" i]')
      .first();
    if (await ratioTrigger.isVisible().catch(() => false)) {
      await ratioTrigger.click({ timeout: 3000 }).catch(() => {});
      const ratioItem = page
        .locator('[role="menuitemradio"], [role="menuitem"], [role="option"]')
        .filter({ hasText: new RegExp(`^${normalizedRatio}\\b`, "i") })
        .first();
      if (await ratioItem.isVisible({ timeout: 2500 }).catch(() => false)) {
        await ratioItem.click({ timeout: 3000 }).catch(() => {});
        applied.aspectRatio = normalizedRatio;
      } else {
        await page.keyboard.press("Escape").catch(() => {});
      }
    } else {
      // Legacy radio fallback
      const ratioRadio = page
        .getByRole("radio", { name: new RegExp(normalizedRatio, "i") })
        .first();
      if (await ratioRadio.isVisible().catch(() => false)) {
        await ratioRadio.click({ timeout: 3000 }).catch(() => {});
        applied.aspectRatio = normalizedRatio;
      }
    }
  }

  if (normalizedRes && (normalizedRes === "1K" || normalizedRes === "2K")) {
    const resRadio = page
      .getByRole("radio", { name: new RegExp(`^${normalizedRes}$`, "i") })
      .first();
    if (await resRadio.isVisible().catch(() => false)) {
      await resRadio.click({ timeout: 3000 }).catch(() => {});
      applied.resolution = normalizedRes;
    }
  }

  if (normalizedCount) {
    const countPatterns = [
      new RegExp(`^x\\s*${normalizedCount}$`, "i"),
      new RegExp(`^${normalizedCount}$`, "i"),
      new RegExp(
        `^${normalizedCount}\\s*(image|images|imagem|imagens|variacao|variacoes|variações)$`,
        "i"
      ),
    ];
    let countClicked = false;
    for (const pat of countPatterns) {
      for (const role of ["radio", "button", "option"]) {
        const el = page.getByRole(role, { name: pat }).first();
        if (await el.isVisible().catch(() => false)) {
          await el.click({ timeout: 3000 }).catch(() => {});
          countClicked = true;
          applied.count = normalizedCount;
          break;
        }
      }
      if (countClicked) break;
    }
    if (!countClicked) {
      const ok = await clickFirstVisible(
        page.locator(
          `button:has-text("x${normalizedCount}"), [role="option"]:has-text("x${normalizedCount}")`
        )
      );
      if (ok) applied.count = normalizedCount;
    }
  }

  if (normalizedReasoning) {
    const pat = new RegExp(`^(${normalizedReasoning.pt}|${normalizedReasoning.en})$`, "i");
    const reasoningRadio = page.getByRole("radio", { name: pat }).first();
    if (await reasoningRadio.isVisible().catch(() => false)) {
      await reasoningRadio.click({ timeout: 3000 }).catch(() => {});
      applied.reasoning = normalizedReasoning.pt;
    }
  }

  // Always dismiss the CDK settings overlay so it never blocks subsequent prompt clicks.
  await dismissOverlays(page);

  const activePill = await page
    .locator('button[aria-label="Gatilho de configurações"], button[aria-label*="settings trigger" i]')
    .first()
    .innerText()
    .then((t) => t.trim().replace(/\s+/g, " "))
    .catch(() => null);

  return {
    configured: true,
    ...applied,
    activeSettings: activePill || null,
  };
}

async function ensureProjectOpen(page) {
  // The SPA must be hydrated before we can tell whether we are on the
  // dashboard or inside a project. Without this wait the prompt input is
  // invisible to findPromptInput and generation fails with
  // "Could not locate the prompt input".
  await waitForFlowReady(page);

  const hasPrompt = await findPromptInput(page).then((el) => Boolean(el));
  if (hasPrompt) return;

  const newProjectBtn = page
    .locator(
      'button:has-text("New project"), button:has-text("Novo projeto"), button:has-text("Create with Flow"), a:has-text("New project")'
    )
    .first();

  if (await newProjectBtn.isVisible().catch(() => false)) {
    await newProjectBtn.click({ timeout: 5000 }).catch(() => {});
    // Clicking "Novo projeto" navigates to /project/<id>; wait for that
    // route to hydrate before looking for the prompt input again.
    await page
      .waitForURL(/\/project\//, { timeout: 15000 })
      .catch(() => {});
    await waitForFlowReady(page);
    await page
      .locator('[role="textbox"]')
      .first()
      .waitFor({ state: "visible", timeout: 10000 })
      .catch(() => {});
  }
}

function normalizeText(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

export async function findPromptInput(page) {
  const candidates = [
    page.locator('[role="textbox"][aria-label*="criar" i]'),
    page.locator('[role="textbox"][aria-label*="create" i]'),
    page.locator('[role="textbox"][aria-label*="prompt" i]'),
    page.locator('textarea[placeholder*="prompt" i], textarea[placeholder*="describe" i], textarea[placeholder*="descreva" i]'),
    page.locator('[role="textbox"][aria-label]'),
    page.locator('[role="textbox"][contenteditable="true"]'),
    page.locator('[role="textbox"]'),
    page.locator('textarea'),
    page.locator('[contenteditable="true"]'),
  ];

  const seen = [];
  for (const loc of candidates) {
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const item = loc.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const box = await item.boundingBox().catch(() => null);
      if (!box || box.width < 120 || box.height < 18) continue;
      const aria = (await item.getAttribute("aria-label").catch(() => "")) || "";
      const ph = (await item.getAttribute("placeholder").catch(() => "")) || "";
      const meta = normalizeText(`${aria} ${ph}`);
      if (box.y < 120 && box.width < 260) continue; // skip top chrome/project name inputs
      if (/texto editavel|editable text|nome do projeto|project name/.test(meta)) continue;
      const key = `${Math.round(box.x)}:${Math.round(box.y)}:${Math.round(box.width)}:${Math.round(box.height)}`;
      if (seen.some((s) => s.key === key)) continue;
      const score =
        (box.y > 300 ? 1000 : 0) +
        (/criar|create|prompt|descreva|describe/.test(meta) ? 500 : 0) +
        box.width +
        box.height;
      seen.push({ item, score, key });
    }
  }
  seen.sort((a, b) => b.score - a.score);
  return seen[0]?.item || null;
}

async function collectLargeImageSources(page) {
  return page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll("img"));
    return imgs
      .filter((img) => {
        const src = img.currentSrc || img.src || "";
        if (!src) return false;
        const rect = img.getBoundingClientRect();
        const w = img.naturalWidth || rect.width;
        const h = img.naturalHeight || rect.height;
        return w >= 200 && h >= 200;
      })
      .map((img) => ({
        src: img.currentSrc || img.src,
        alt: img.alt || "",
        width: img.naturalWidth || Math.round(img.getBoundingClientRect().width),
        height: img.naturalHeight || Math.round(img.getBoundingClientRect().height),
      }));
  });
}

async function saveImageFromSrc(page, src, filePath) {
  const base64Data = await page.evaluate(async (url) => {
    const res = await fetch(url);
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }, src);

  const match = String(base64Data).match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) {
    throw new Error(`Unexpected image data format for ${src.slice(0, 60)}`);
  }
  const ext = match[1] === "jpeg" ? "jpg" : match[1];
  const finalPath = filePath.replace(/\.[^.]+$/, `.${ext}`);
  fs.writeFileSync(finalPath, Buffer.from(match[2], "base64"));
  return finalPath;
}

export async function uploadReferenceImages(page, imagePaths = []) {
  const files = (imagePaths || [])
    .filter(Boolean)
    .map((p) => path.resolve(String(p).replace(/^"|"$/g, "")));
  const missing = files.filter((p) => !fs.existsSync(p));
  if (missing.length) {
    return { ok: false, message: `Reference image(s) not found: ${missing.join(", ")}` };
  }
  if (!files.length) return { ok: true, uploaded: [] };

  await dismissOverlays(page);

  // 1) Try existing file inputs if already present in DOM
  for (const sel of ['input[type="file"][accept*="image"]', 'input[type="file"]']) {
    const loc = page.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      try {
        await loc.nth(i).setInputFiles(files, { timeout: 3000 });
        await page.waitForTimeout(400);
        return { ok: true, uploaded: files, method: "file-input", selector: sel };
      } catch {}
    }
  }

  // 2) Open the "+" elements picker modal first (current Flow UI hides upload inside it)
  const addTrigger = page
    .locator(
      'button[aria-label="Adicionar elementos à caixa de comando"], button[aria-label*="Add elements" i]'
    )
    .first();
  if (await addTrigger.isVisible().catch(() => false)) {
    await addTrigger.click({ timeout: 4000 }).catch(() => {});
  }

  // 3) Click "Fazer upload de mídia" / "Upload media" and capture native filechooser
  const uploadBtn = page
    .locator(
      'button:has-text("Fazer upload de mídia"), button:has-text("Upload media"), button:has-text("Fazer upload"), button:has-text("Upload"), [aria-label*="upload" i], [aria-label*="carregar" i]'
    )
    .first();
  if (await uploadBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    try {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 6000 }),
        uploadBtn.click({ timeout: 3000 }),
      ]);
      await chooser.setFiles(files);
      await page.waitForTimeout(500);
      await dismissOverlays(page);
      return { ok: true, uploaded: files, method: "filechooser" };
    } catch {}
  }

  await dismissOverlays(page);
  const snapshot = await inspectFlowPage(page).catch(() => null);
  return {
    ok: false,
    message:
      "Could not find an image upload control on Flow. Check visible controls below.",
    controls: snapshot?.controls?.slice(0, 25) || [],
  };
}

export async function generateFlowImage(
  page,
  {
    prompt,
    outputDir,
    timeoutMs = 120000,
    aspectRatio,
    count,
    reasoning,
    model,
    resolution,
    downloadFullRes = false,
    filenamePrefix,
    projectUrl,
    referenceImages = [],
  }
) {
  const summary = await getPageSummary(page);
  if (summary.requiresLogin) {
    return {
      ok: false,
      requiresLogin: true,
      url: summary.url,
      message:
        "Google Flow requires login in the browser window. Call flow_wait_for_login so the user can sign in.",
    };
  }

  if (projectUrl && !page.url().startsWith(projectUrl)) {
    await page.goto(projectUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  }

  await ensureProjectOpen(page);
  await ensureFlowAgentDisabled(page);
  const configResult = await configureGenerationSettings(page, {
    aspectRatio,
    count,
    reasoning,
    model,
    resolution,
  });
  await ensureImageMode(page);
  await ensureFlowAgentDisabled(page);
  await dismissOverlays(page);

  let uploadResult = null;
  if (referenceImages && referenceImages.length) {
    uploadResult = await uploadReferenceImages(page, referenceImages);
    if (!uploadResult.ok) {
      return {
        ok: false,
        url: page.url(),
        message: uploadResult.message,
        uploadResult,
      };
    }
  }

  const promptInput = await findPromptInput(page);
  if (!promptInput) {
    const snapshot = await inspectFlowPage(page).catch(() => null);
    return {
      ok: false,
      url: page.url(),
      message: "Could not locate the prompt input on Google Flow.",
      controls: snapshot?.controls?.slice(0, 25) || [],
      uploadResult,
    };
  }

  const beforeImages = await collectLargeImageSources(page);
  const beforeSrcSet = new Set(beforeImages.map((i) => i.src));

  await dismissOverlays(page);
  await promptInput.click({ timeout: 5000 });
  const tagName = await promptInput.evaluate((el) => el.tagName.toLowerCase());
  if (tagName === "textarea" || tagName === "input") {
    await promptInput.fill(prompt);
  } else {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(prompt);
  }

  // Try clicking a Generate / Create / Arrow submit button
  const submitBtn = page
    .locator(
      'button[aria-label*="Iniciar geração" i], button[aria-label*="Generate" i], button[aria-label*="Create" i], button[aria-label*="Send" i], button[aria-label*="Gerar" i], button:has-text("Generate"), button:has-text("Create"), button:has-text("Gerar")'
    )
    .first();

  if (await submitBtn.isVisible().catch(() => false)) {
    await submitBtn.click();
  } else {
    await promptInput.press("Enter");
  }

  const desiredCount = Math.max(1, Math.min(Number(count) || 1, 4));
  const deadline = Date.now() + timeoutMs;
  let newImages = [];
  let firstSeenAt = null;

  while (Date.now() < deadline) {
    await page.waitForTimeout(800);
    const currentImages = await collectLargeImageSources(page);
    newImages = currentImages.filter((img) => !beforeSrcSet.has(img.src));
    if (newImages.length > 0 && !firstSeenAt) firstSeenAt = Date.now();
    if (newImages.length >= desiredCount) {
      await page.waitForTimeout(400);
      const settled = await collectLargeImageSources(page);
      newImages = settled.filter((img) => !beforeSrcSet.has(img.src));
      break;
    }
    // If we have at least one image and no new ones arrived for a while, accept the batch.
    if (firstSeenAt && Date.now() - firstSeenAt > 8000) {
      const settled = await collectLargeImageSources(page);
      newImages = settled.filter((img) => !beforeSrcSet.has(img.src));
      if (newImages.length > 0) break;
    }
  }

  if (newImages.length === 0) {
    const snapshot = await inspectFlowPage(page).catch(() => null);
    return {
      ok: false,
      url: page.url(),
      message: `Timed out after ${timeoutMs}ms waiting for generated images.`,
      controls: snapshot?.controls?.slice(0, 20) || [],
    };
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const basePrefix = filenamePrefix
    ? filenamePrefix.replace(/[^a-zA-Z0-9._-]/g, "_")
    : `flow-${timestamp}`;
  const savedFiles = [];

  const wantFullRes = Boolean(downloadFullRes || String(resolution || "").toUpperCase() === "4K");
  const targetRes = resolution ? String(resolution).toUpperCase() : "2K";

  if (wantFullRes) {
    for (let i = 0; i < newImages.length; i++) {
      try {
        const dl = await downloadFlowMedia(page, {
          index: i,
          resolution: targetRes,
          outputDir,
          filename: `${basePrefix}-${i + 1}`,
        });
        if (dl.ok) {
          savedFiles.push({
            path: dl.path,
            sizeBytes: dl.sizeBytes,
            resolution: dl.resolution,
          });
          // Navigate back to project grid if /edit/ was opened
          if (page.url().includes("/edit/")) {
            await page.goBack({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => {});
            await page.waitForTimeout(600);
          }
          continue;
        }
      } catch {}
    }
  }

  // Standard fast save (or fallback for any images not saved via full-res download)
  if (savedFiles.length === 0) {
    for (let i = 0; i < newImages.length; i++) {
      const img = newImages[i];
      const targetPath = path.join(outputDir, `${basePrefix}-${i + 1}.png`);
      try {
        const saved = await saveImageFromSrc(page, img.src, targetPath);
        savedFiles.push({ path: saved, width: img.width, height: img.height });
      } catch {
        const el = page.locator(`img[src="${img.src}"]`).first();
        if (await el.isVisible().catch(() => false)) {
          await el.screenshot({ path: targetPath });
          savedFiles.push({ path: targetPath, width: img.width, height: img.height });
        }
      }
    }
  }

  return {
    ok: true,
    url: page.url(),
    prompt,
    settings: configResult.activeSettings || null,
    aspectRatio: configResult.aspectRatio || aspectRatio || null,
    model: configResult.model || model || null,
    resolution: configResult.resolution || resolution || null,
    requestedCount: count || null,
    count: savedFiles.length,
    files: savedFiles,
    upload: uploadResult,
  };
}

export async function downloadFlowMedia(
  page,
  { index = 0, resolution = "1K", outputDir, filename }
) {
  const summary = await getPageSummary(page);
  if (summary.requiresLogin) {
    return {
      ok: false,
      requiresLogin: true,
      url: summary.url,
      message: "Google Flow requires login in the browser window.",
    };
  }

  await dismissOverlays(page);

  if (!page.url().includes("/edit/")) {
    const mediaImgs = page.locator('main img:not([class*="gb_"])');
    const total = await mediaImgs.count();
    if (total === 0) {
      return {
        ok: false,
        url: page.url(),
        message: "No generated images found on the current Google Flow page.",
      };
    }
    const targetIdx = Math.min(index, total - 1);
    await mediaImgs.nth(targetIdx).click({ timeout: 8000 });
    await page.waitForURL(/\/edit\//, { timeout: 10000 }).catch(() => {});
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const baseName = filename
    ? filename.replace(/\.[^.]+$/, "")
    : `flow-${new Date().toISOString().replace(/[:.]/g, "-")}-${resolution}`;

  const downloadBtn = page
    .locator('button[aria-label="Baixar mídia"], button[aria-label*="Download" i]')
    .first();

  if (await downloadBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
    await downloadBtn.click({ timeout: 8000 });
    const resItem = page
      .getByRole("menuitem", { name: new RegExp(`^${resolution}\\b`, "i") })
      .first();
    if (await resItem.isVisible({ timeout: 4000 }).catch(() => false)) {
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 30000 }),
        resItem.click({ timeout: 5000 }),
      ]);
      const suggested = download.suggestedFilename() || "";
      const extMatch = path.extname(suggested).match(/^\.(png|jpg|jpeg|webp)$/i);
      const suggestedExt = extMatch ? extMatch[0].toLowerCase() : ".jpg";
      const targetPath = path.join(outputDir, `${baseName}${suggestedExt}`);
      await download.saveAs(targetPath);

      const stat = fs.statSync(targetPath);
      return {
        ok: true,
        url: page.url(),
        resolution,
        path: targetPath,
        sizeBytes: stat.size,
      };
    }
  }

  // Fallback: save directly from the largest visible image src
  const imgs = await collectLargeImageSources(page);
  const target = imgs[Math.min(index, Math.max(0, imgs.length - 1))];
  if (!target) {
    return {
      ok: false,
      url: page.url(),
      message: "Could not find download button or image source on the page.",
    };
  }
  const savedPath = await saveImageFromSrc(page, target.src, path.join(outputDir, `${baseName}.png`));
  const stat = fs.statSync(savedPath);
  return {
    ok: true,
    url: page.url(),
    resolution: "fallback",
    path: savedPath,
    sizeBytes: stat.size,
  };
}

export async function runBrowserAction(page, { action, selector, text, key, waitMs, screenshotPath }) {
  switch (action) {
    case "click_text": {
      if (!text) throw new Error("text is required for click_text");
      await page.getByText(text, { exact: false }).first().click({ timeout: 8000 });
      break;
    }
    case "click_selector": {
      if (!selector) throw new Error("selector is required for click_selector");
      await page.locator(selector).first().click({ timeout: 8000 });
      break;
    }
    case "fill": {
      if (!selector || text === undefined) throw new Error("selector and text are required for fill");
      await page.locator(selector).first().fill(text, { timeout: 8000 });
      break;
    }
    case "press_key": {
      if (!key) throw new Error("key is required for press_key");
      await page.keyboard.press(key);
      break;
    }
    case "wait": {
      await page.waitForTimeout(waitMs || 2000);
      break;
    }
    case "screenshot": {
      if (!screenshotPath) throw new Error("screenshotPath is required for screenshot");
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: false });
      return { ok: true, action, screenshotPath, url: page.url() };
    }
    default:
      throw new Error(`Unsupported action: ${action}`);
  }

  return { ok: true, action, url: page.url(), title: await page.title().catch(() => "") };
}

export async function deleteOldProjects(
  page,
  { flowUrl = "https://flow.google.com/", keepLatest = 5, maxDelete = 20, dryRun = false } = {}
) {
  const summary = await getPageSummary(page);
  if (summary.requiresLogin) {
    return {
      ok: false,
      requiresLogin: true,
      url: summary.url,
      message: "Google Flow requires login in the browser window.",
    };
  }

  // Navigate to the dashboard where project cards and delete buttons live
  if (/\/project\//.test(page.url()) || !page.url().includes("flow.google")) {
    await page.goto(flowUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  }
  await waitForFlowReady(page, { timeoutMs: 25000 });
  await dismissOverlays(page);

  const deleteLocator = page.locator(
    'button[aria-label="Excluir projeto"], button[aria-label*="Delete project" i]'
  );

  // Give cards a moment to render if dashboard just loaded
  await deleteLocator.first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  const initialCount = await deleteLocator.count().catch(() => 0);
  const keep = Math.max(0, Number(keepLatest) || 0);
  const limit = Math.max(1, Math.min(Number(maxDelete) || 20, 100));

  if (initialCount <= keep) {
    return {
      ok: true,
      dryRun,
      initialCount,
      deletedCount: 0,
      remainingCount: initialCount,
      keepLatest: keep,
      message: `Nothing to delete (${initialCount} projects found, keeping ${keep}).`,
    };
  }

  const toDeleteCount = Math.min(initialCount - keep, limit);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      initialCount,
      wouldDeleteCount: toDeleteCount,
      remainingCount: initialCount - toDeleteCount,
      keepLatest: keep,
    };
  }

  let deletedCount = 0;
  for (let i = 0; i < toDeleteCount; i++) {
    const currentCount = await deleteLocator.count().catch(() => 0);
    if (currentCount <= keep) break;

    const btn = deleteLocator.nth(keep);
    if (!(await btn.isVisible().catch(() => false))) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
    }
    await btn.click({ timeout: 5000 });

    // Confirm deletion if a confirmation dialog appears
    const confirmBtn = page
      .locator(
        '[role="dialog"] button:has-text("Excluir"), [role="dialog"] button:has-text("Delete"), mat-dialog-container button:has-text("Excluir"), mat-dialog-container button:has-text("Delete"), [role="alertdialog"] button:has-text("Excluir"), [role="alertdialog"] button:has-text("Delete"), button:has-text("Confirmar"), button:has-text("Confirm")'
      )
      .last();
    if (await confirmBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await confirmBtn.click({ timeout: 4000 });
    }

    // Wait for the project card count to drop
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const nextCount = await deleteLocator.count().catch(() => currentCount);
      if (nextCount < currentCount) break;
      await page.waitForTimeout(100);
    }

    deletedCount++;
  }

  const remainingCount = await deleteLocator.count().catch(() => 0);
  return {
    ok: true,
    dryRun: false,
    initialCount,
    deletedCount,
    remainingCount,
    keepLatest: keep,
  };
}
