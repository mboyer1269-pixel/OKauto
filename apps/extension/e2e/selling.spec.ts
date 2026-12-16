import { test, expect } from "@playwright/test";
import { fileURLToPath } from "url";

for (const scenario of ["automatic", "confirmed", "no-intent", "ambiguous", "changed-after-prompt", "dismissed", "changed-before-save", "inferred"] as const) {
  test(`seller cards verify the identity and age of a publication: ${scenario}`, async ({ page }) => {
    const selling = "https://www.facebook.com/marketplace/you/selling";
    await page.route(selling, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <main><h1>Vos annonces</h1><article role="article"><span>2024 Buick Envista Avenir</span>
      <p>Stock U12345</p><p>26 495 $CA</p><p>Publié il y a quelques secondes</p>
      <a href="/marketplace/edit?listing_id=123">Modifier</a></article>
      <article role="article"><span>2025 Buick Envista Sport</span><p>26 495 $CA</p></article></main>
      <script type="application/json">{"listing":{"id":"456","marketplace_listing_title":"2025 Buick Envista Sport"}}</script>` }));
    await page.goto(selling);
    await page.evaluate((mode) => {
      const at = Date.now();
      // Recover a click when navigation interrupted the asynchronous storage write.
      if (mode !== "no-intent") sessionStorage.setItem("suivia-marketplace-publish-intent-v1", JSON.stringify({
        vehicleId: "buick", startedAt: at, publishClickedAt: at,
      }));
      if (["confirmed", "changed-after-prompt", "dismissed"].includes(mode)) {
        document.querySelector("article p:last-of-type")!.textContent = "Publié hier";
      }
      if (mode === "inferred") {
        document.querySelector("article a")!.remove();
        document.querySelector("script")!.textContent = JSON.stringify([
          { id: "123", marketplace_listing_title: "2024 Buick Envista Avenir" },
          { id: "456", marketplace_listing_title: "2025 Buick Envista Sport" },
        ]);
      }
      if (mode === "ambiguous") {
        const extra = document.querySelector("article")!.cloneNode(true) as HTMLElement;
        extra.querySelector("a")!.setAttribute("href", "/marketplace/edit?listing_id=789");
        document.querySelector("main")!.append(extra);
      }
      let observations = 0;
      Object.assign(window, { chrome: {
        storage: { local: { get: (keys: string[], cb: (value: unknown) => void) => {
          if (mode === "changed-before-save" && keys.length === 1 && ++observations === 2) {
            document.querySelector("article p")!.textContent = "Stock OTHER";
          }
          cb({
          pendingRelier: true, pendingPublication: { startedAt: at,
            vehicle: { id: "buick", year: 2024, make: "Buick", model: "Envista", stockNumber: "U12345" } },
          });
        }, remove: () => {} } },
        runtime: { onMessage: { addListener: () => {} }, sendMessage: (
          msg: { type: string; automatic?: boolean; externalUrl?: string; listings?: { externalId: string }[] },
          cb: (r: unknown) => void,
        ) => {
          if (msg.type === "LISTING_CONFIRMED") {
            document.body.dataset.confirmed = msg.externalUrl;
            document.body.dataset.automatic = String(msg.automatic);
          }
          if (msg.type === "LINK_LISTINGS") document.body.dataset.scan = msg.listings?.map(row => row.externalId).sort().join(",");
          cb({ success: true });
        } },
      } });
    }, scenario);
    await page.addScriptTag({ path: fileURLToPath(new URL("../dist/content.js", import.meta.url)) });
    await expect(page.locator("body")).toHaveAttribute("data-scan", scenario === "ambiguous" ? "123,456,789" : "123,456");
    const confirm = page.getByRole("button", { name: "Confirmer la liaison", exact: true });
    if (scenario === "automatic") {
      await expect(page.locator("body")).toHaveAttribute("data-confirmed", "https://www.facebook.com/marketplace/item/123/");
      await expect(page.locator("body")).toHaveAttribute("data-automatic", "true");
      await expect(confirm).toHaveCount(0);
      return;
    }
    if (scenario === "no-intent" || scenario === "ambiguous" || scenario === "changed-before-save") {
      await page.waitForTimeout(1800);
      await expect(confirm).toHaveCount(0);
      await expect(page.locator("body")).not.toHaveAttribute("data-confirmed", /.+/);
      return;
    }
    await expect(confirm).toBeVisible();
    await expect(page.locator("body")).not.toHaveAttribute("data-confirmed", /.+/);
    if (scenario === "dismissed") {
      await page.getByRole("button", { name: "Fermer", exact: true }).click();
      await page.waitForTimeout(1800);
      await expect(confirm).toHaveCount(0);
      return;
    }
    if (scenario === "changed-after-prompt") {
      await page.locator("article p").first().evaluate(node => { node.textContent = "Stock OTHER"; });
    }
    await confirm.click();
    if (scenario === "changed-after-prompt") {
      await expect(page.getByText(/Liaison non confirmée/)).toBeVisible();
      await expect(page.locator("body")).not.toHaveAttribute("data-confirmed", /.+/);
    } else {
      await expect(page.locator("body")).toHaveAttribute("data-confirmed", "https://www.facebook.com/marketplace/item/123/");
    }
  });
}

for (const owned of [true, false]) {
  test(`item page requires a visible edit link for the same item to auto-link: ${owned}`, async ({ page }) => {
    const url = "https://www.facebook.com/marketplace/item/777/";
    await page.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <div role="main"><h1>2026 Chevrolet Silverado · 26468-NEUF</h1><p>Publié à l’instant</p>
      <a href="/marketplace/edit?listing_id=${owned ? "777" : "888"}">Modifier</a></div>` }));
    await page.goto(url);
    await page.evaluate(() => {
      const at = Date.now();
      const pending = { vehicle: { id: "truck", stockNumber: "26468-NEUF" }, startedAt: at, publishClickedAt: at };
      sessionStorage.setItem("suivia-marketplace-publish-intent-v1", JSON.stringify({
        vehicleId: "truck", startedAt: at, publishClickedAt: at,
      }));
      Object.assign(window, { chrome: {
        storage: { local: { get: (_: unknown, cb: (r: unknown) => void) => cb({ pendingPublication: pending }) } },
        runtime: { onMessage: { addListener: () => {} }, sendMessage: (
          msg: { type: string; automatic: boolean; externalUrl: string }, cb: (r: unknown) => void,
        ) => {
          if (msg.type === "LISTING_CONFIRMED" && msg.automatic) document.body.dataset.saved = msg.externalUrl;
          cb({ success: true });
        } },
      } });
    });
    await page.addScriptTag({ path: fileURLToPath(new URL("../dist/content.js", import.meta.url)) });
    if (owned) {
      await expect(page.locator("body")).toHaveAttribute("data-saved", url);
    } else {
      await expect(page.getByRole("button", { name: "Confirmer la liaison" })).toBeVisible();
      await expect(page.locator("body")).not.toHaveAttribute("data-saved", /.+/);
    }
  });
}
