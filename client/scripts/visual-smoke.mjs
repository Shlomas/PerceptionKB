import { chromium } from "playwright";

const viewports = [
  { name: "desktop", width: 1366, height: 820 },
  { name: "mobile", width: 390, height: 844 },
];

const browser = await chromium.launch();

try {
  for (const viewport of viewports) {
    const page = await browser.newPage({ viewport });
    await page.goto("http://127.0.0.1:5173/", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Perception View" }).waitFor();
    await page.locator("#perception-panel canvas").waitFor();
    await page.waitForTimeout(500);

    const canvasCheck = await page.locator("#perception-panel canvas").evaluate(
      (canvas) => {
        const source = canvas instanceof HTMLCanvasElement ? canvas : null;
        if (!source) {
          return { ok: false, reason: "Canvas element missing" };
        }

        const sample = document.createElement("canvas");
        sample.width = 64;
        sample.height = 64;
        const context = sample.getContext("2d");
        if (!context) {
          return { ok: false, reason: "2D sample context unavailable" };
        }

        context.drawImage(source, 0, 0, sample.width, sample.height);
        const data = context.getImageData(0, 0, sample.width, sample.height).data;
        let nonBackgroundPixels = 0;

        for (let index = 0; index < data.length; index += 4) {
          const red = data[index];
          const green = data[index + 1];
          const blue = data[index + 2];

          if (Math.abs(red - 247) + Math.abs(green - 249) + Math.abs(blue - 252) > 18) {
            nonBackgroundPixels += 1;
          }
        }

        return {
          ok: nonBackgroundPixels > 40,
          nonBackgroundPixels,
          width: source.width,
          height: source.height,
        };
      },
    );

    if (!canvasCheck.ok) {
      throw new Error(
        `${viewport.name} canvas check failed: ${JSON.stringify(canvasCheck)}`,
      );
    }

    const canvasBox = await page.locator("#perception-panel canvas").boundingBox();
    if (!canvasBox) {
      throw new Error(`${viewport.name} canvas box unavailable`);
    }

    const initialMenuText = await dispatchPanelContextMenu(
      page,
      canvasBox.x + canvasBox.width / 2,
      canvasBox.y + canvasBox.height / 2,
    );
    assertMenuText(initialMenuText, "Create new node");

    await page.locator("[data-action='create-node']").click();
    await page.locator("#item-json").waitFor();
    const editorText = await page.locator("#item-json").inputValue();
    if (!editorText.includes("New node")) {
      throw new Error(`Expected create-node editor, got ${JSON.stringify(editorText)}`);
    }
    await page.locator("#close-editor").click();

    await page.getByRole("button", { name: "Conversation Map" }).click();
    await page.locator(".summarizer-card").waitFor();
    await page.locator(".toolbar-ready").waitFor();
    await page.locator(".zoom-controls").waitFor();
    await page.getByRole("button", { name: "Zoom in" }).waitFor();
    await page.getByRole("button", { name: "Zoom out" }).waitFor();
    const autoRelinkChecked = await page.locator("#auto-relink-summary").isChecked();
    if (!autoRelinkChecked) {
      throw new Error(`${viewport.name} summary auto-relink should default to enabled`);
    }
    await page.getByRole("button", { name: "Layer Explorer" }).click();
    await page.locator(".layer-explorer-layout").waitFor();
    await page.locator("#layer-explorer-panel canvas").waitFor();
    await page.locator(".knowledge-agent-tray").waitFor();
    await page.locator("#knowledge-agent-select").waitFor();
    await page.locator("#layer-focus-select").waitFor();
    await page.getByRole("button", { name: "Manual list" }).waitFor();
    await page.getByRole("button", { name: "Connected path" }).waitFor();
    await page.locator("#repository-path-input").waitFor();
    await page.locator("#knowledge-agent-select").selectOption("repository-scanner");
    await page.getByRole("button", { name: "Scan repository" }).waitFor();
    await page.getByText("Deterministic · no LLM").waitFor();
    await page.locator("#layer-focus-select").selectOption("filesystem");
    await page.waitForTimeout(500);

    if (viewport.name === "desktop") {
      const filesystemCanvas = await page.locator("#layer-explorer-panel canvas").boundingBox();
      if (!filesystemCanvas) throw new Error("Filesystem canvas box unavailable");
      const candidates = Array.from({ length: 7 }, (_, row) => Array.from({ length: 9 }, (_, column) => [0.12 + column * 0.1, 0.18 + row * 0.09])).flat();
      let selectedFolder = false;
      for (const [x, y] of candidates) {
        await page.mouse.click(filesystemCanvas.x + filesystemCanvas.width * x, filesystemCanvas.y + filesystemCanvas.height * y);
        await page.waitForTimeout(150);
        if (await page.locator("#expand-hierarchy-selected").isEnabled()) {
          selectedFolder = true;
          break;
        }
      }
      if (!selectedFolder) throw new Error("Could not select a top-level filesystem folder");
      await page.locator("#expand-hierarchy-selected").click();
      await page.locator("#collapse-hierarchy-selected").waitFor({ state: "visible" });
      await page.waitForTimeout(400);
      await page.screenshot({ path: "/tmp/filesystem-expanded.png", fullPage: true });
      await page.locator("#collapse-hierarchy-selected").click();
      await page.locator("#expand-hierarchy-all").click();
      await page.waitForTimeout(300);
      if (!(await page.locator("#collapse-hierarchy-all").isEnabled())) throw new Error("Expand all did not enable collapse all");
      await page.locator("#collapse-hierarchy-all").click();
      await page.locator("#layer-focus-select").selectOption("codeStructure");
      await page.waitForTimeout(500);
      await page.screenshot({ path: "/tmp/code-structure-collapsed.png", fullPage: true });
      const codeCanvas = await page.locator("#layer-explorer-panel canvas").boundingBox();
      if (!codeCanvas) throw new Error("Code structure canvas box unavailable");
      const codeCandidates = Array.from({ length: 7 }, (_, row) => Array.from({ length: 9 }, (_, column) => [0.12 + column * 0.1, 0.18 + row * 0.09])).flat();
      let selectedScript = false;
      for (const [x, y] of codeCandidates) {
        await page.mouse.click(codeCanvas.x + codeCanvas.width * x, codeCanvas.y + codeCanvas.height * y);
        await page.waitForTimeout(150);
        if (await page.locator("#expand-hierarchy-selected").isEnabled()) {
          selectedScript = true;
          break;
        }
      }
      if (!selectedScript) throw new Error("Could not select an expandable script scope");
      await page.locator("#expand-hierarchy-selected").click();
      await page.waitForTimeout(400);
      await page.screenshot({ path: "/tmp/code-structure-expanded.png", fullPage: true });
      await page.locator("#collapse-hierarchy-selected").click();
      await page.locator("#expand-hierarchy-all").click();
      await page.waitForTimeout(300);
      if (!(await page.locator("#collapse-hierarchy-all").isEnabled())) throw new Error("Code subtree expand all did not enable collapse all");
      await page.locator("#collapse-hierarchy-all").click();
    }

    await page.getByRole("button", { name: /Explore 2/ }).click();
    await page.locator(".explore2-layout").waitFor();
    await page.locator("#explore2-panel canvas").waitFor();
    await page.locator(".explore2-metrics").waitFor();
    await page.getByText(/draw calls · instanced/).waitFor();
    const firstCategory = page.locator("[data-category-visibility]").first();
    const preservedCanvas = await firstCategory.evaluate((input) => {
      const canvas = document.querySelector("#explore2-panel canvas");
      input.click();
      return canvas === document.querySelector("#explore2-panel canvas");
    });
    if (!preservedCanvas) {
      throw new Error("Explore 2 recreated its canvas while changing layer visibility");
    }
    await firstCategory.evaluate((input) => input.click());
    await page.locator("#layer-focus-select").selectOption("chat");
    await page.waitForTimeout(250);
    await page.screenshot({ path: `/tmp/explore2-${viewport.name}.png`, fullPage: true });

    await page.screenshot({
      path: `/tmp/perception-${viewport.name}.png`,
      fullPage: true,
    });
    await page.close();
    console.log(`${viewport.name}: ${JSON.stringify(canvasCheck)}`);
  }
} finally {
  await browser.close();
}

function assertMenuText(menuText, menuItemName) {
  if (!menuText?.includes(menuItemName)) {
    throw new Error(`Expected menu item "${menuItemName}", got ${JSON.stringify(menuText)}`);
  }
}

async function dispatchPanelContextMenu(page, clientX, clientY) {
  return page.locator(".visual-panel").evaluate(
    (panel, eventInit) => {
      panel.dispatchEvent(
        new MouseEvent("contextmenu", {
          clientX: eventInit.clientX,
          clientY: eventInit.clientY,
          bubbles: true,
          cancelable: true,
        }),
      );
      return document.querySelector("#context-menu-root")?.textContent ?? "";
    },
    { clientX, clientY },
  );
}
