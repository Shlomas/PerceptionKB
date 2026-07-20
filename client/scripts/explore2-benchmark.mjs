import { chromium } from "playwright";

const entityCount = Number(process.env.EXPLORE2_ENTITY_COUNT ?? 30_000);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.route(/\/api\/conversations\/[^/]+\/knowledge$/, async (route) => {
  const notes = Array.from({ length: entityCount }, (_, index) => ({
    id: `benchmark-note-${index}`,
    profileId: "benchmark",
    categoryId: "facts",
    title: `Benchmark entity ${index}`,
    content: `Synthetic entity ${index}`,
    messageIds: [],
    noteIds: [],
    source: { kind: "manual" },
    metadata: {},
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  await route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      profile: {
        id: "benchmark",
        displayName: "Explore 2 benchmark",
        categories: [{ id: "facts", displayName: "Facts", color: "#557a9b", height: 24 }],
        relations: [],
        agents: [],
      },
      notes,
      connections: [],
    }),
  });
});

try {
  await page.goto("http://127.0.0.1:5173/", { waitUntil: "networkidle" });
  const startedAt = performance.now();
  await page.getByRole("button", { name: /Explore 2/ }).click();
  await page.locator("#explore2-panel canvas").waitFor();
  await page.getByText(/visible entities · .*draw calls · instanced/).waitFor({ timeout: 30_000 });
  const elapsedMs = Math.round(performance.now() - startedAt);
  const metrics = await page.locator(".explore2-metrics").textContent();
  const canvasCount = await page.locator("#explore2-panel canvas").count();
  const visibleCount = Number(metrics?.split(" visible entities")[0].replaceAll(",", ""));
  if (canvasCount !== 1 || !metrics?.includes("instanced") || visibleCount < entityCount) throw new Error(`Unexpected renderer state: ${metrics}`);
  console.log(JSON.stringify({ entityCount, elapsedMs, metrics }));
} finally {
  await page.close();
  await browser.close();
}
