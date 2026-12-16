/* global process, chrome, URL, window, console, location */
/* eslint no-restricted-imports: off -- local Chromium test, never bundled */
import { chromium, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const bundle = process.env.BUNDLE_DIR || fileURLToPath(new URL("../dist", import.meta.url));
const manifest = JSON.parse(await readFile(resolve(bundle, "manifest.json"), "utf8"));
const context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  executablePath: process.env.SUIVIA_CHROMIUM_PATH || undefined,
  headless: true,
  args: [`--disable-extensions-except=${bundle}`, `--load-extension=${bundle}`],
});
try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).hostname;
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on("pageerror", error => errors.push(error.message));
  const vehicle = { id: "test-one", year: 2025, make: "Test", model: "Auto", mileage: 1000, price: 10000 };
  const composerUrl = "https://www.facebook.com/marketplace/create/vehicle";
  const saved = [];
  await context.route(/^https?:/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === "https://suivia.ca" && url.pathname === "/api/v1/extension") {
      const key = req.headers()["x-api-key"];
      requests.push(url.href);
      if (key !== "synthetic") return route.fulfill({ status: 401, json: { code: "INVALID_API_KEY" } });
      const next = url.searchParams.get("page") === "2";
      return route.fulfill({ json: {
        organization: { id: "test", name: "Concession de test" },
        user: { id: "test" },
        vehicles: [next ? { ...vehicle, id: "test-two", model: "Deux" } : vehicle],
        pagination: { total: 2, totalPages: 2 },
      } });
    }
    if (url.href === "https://suivia.ca/api/v1/extension/events") {
      const event = req.postDataJSON();
      if (event.eventType === "listing_created") saved.push(event);
      return route.fulfill({ json: { success: true } });
    }
    if (url.href === "https://www.facebook.com/marketplace/you/selling") return route.fulfill({
      contentType: "text/html", body: '<main><article role="article"><span>2025 Test Auto · QA-999</span><p>Listed just now</p><a href="/marketplace/edit?listing_id=987654">Edit</a></article></main>',
    });
    if (url.href === composerUrl) return route.fulfill({
      contentType: "text/html", body: `<main><input type="file" accept="image/*" multiple>
        <button onclick="location.href='/marketplace/you/selling'">Publier</button></main>`,
    });
    if (url.href === "https://suivia.ca/dashboard/listings") return route.fulfill({
      contentType: "text/html", body: "<main>Suivia test</main>",
    });
    return route.abort();
  });
  await page.goto(`chrome-extension://${id}/popup/index.html`);
  await page.locator('[data-tab="settings"]').click();
  await expect(page.locator("#extension-version")).toHaveText(manifest.version);
  await page.locator("#api-key").fill("synthetic");
  await page.locator("#api-url").fill("https://unrelated.example/");
  await page.locator("#save-settings").click();
  await expect(page.getByRole("alert")).toContainText("invalide");
  expect(requests).toHaveLength(0);
  await page.locator("#api-url").fill("https://suivia.ca/");
  await page.locator("#save-settings").click();
  await expect(page.locator(".vehicle-card")).toHaveCount(1);
  await page.locator("#load-more").click();
  await expect(page.locator(".vehicle-card")).toHaveCount(2);
  await expect(page.locator("#load-more")).toBeHidden();
  await page.locator('[data-tab="settings"]').click();
  await page.locator("#api-key").fill("rejected");
  await page.locator("#save-settings").click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(await page.evaluate(async () => (await chrome.storage.local.get("apiKey")).apiKey === "synthetic")).toBe(true);
  console.log("PASS installed popup: version, settings, invalid domain, rejected replacement, pagination");

  const web = await context.newPage();
  await web.goto("https://suivia.ca/dashboard/listings");
  const opened = context.waitForEvent("page");
  await web.evaluate((vehicle) => window.postMessage({
    source: "okauto-web", type: "OKAUTO_START_MARKETPLACE", vehicle, nonce: "test",
  }, location.origin), vehicle);
  const composer = await opened;
  await composer.waitForURL(composerUrl);
  await expect(composer.locator("#okauto-assist-banner")).toBeVisible();
  const unrelated = await context.newPage();
  await unrelated.goto(composerUrl);
  await unrelated.waitForLoadState("networkidle");
  await expect(unrelated.locator("#okauto-assist-banner")).toHaveCount(0);
  await composer.reload({ waitUntil: "networkidle" });
  await expect(composer.locator("#okauto-assist-banner")).toHaveCount(0);
  console.log("PASS installed bridge: automatic start, independent tab and reload isolation");
  const next = context.waitForEvent("page");
  await web.evaluate((vehicle) => {
    window.addEventListener("message", event => {
      if (event.data?.type === "OKAUTO_LISTINGS_CHANGED") window.listingsChanged = true;
    });
    window.postMessage({
      source: "okauto-web", type: "OKAUTO_START_MARKETPLACE",
      vehicle: { ...vehicle, id: "test-two", stockNumber: "QA-999" }, nonce: "test2",
    }, location.origin);
  }, vehicle);
  const posting = await next;
  await posting.waitForURL(composerUrl);
  await expect(posting.locator("#okauto-assist-banner")).toBeVisible();
  await posting.getByRole("button", { name: "Publier", exact: true }).click();
  await posting.waitForURL("https://www.facebook.com/marketplace/you/selling");
  await expect.poll(() => saved.length, { timeout: 8000 }).toBe(1);
  expect(saved[0]).toMatchObject({ vehicleId: "test-two", metadata: {
    source: "extension_auto", externalId: "987654", externalUrl: "https://www.facebook.com/marketplace/item/987654/",
  } });
  await expect.poll(() => web.evaluate(() => window.listingsChanged)).toBe(true);
  await posting.reload({ waitUntil: "networkidle" });
  expect(saved).toHaveLength(1);
  console.log("PASS installed publication: trusted click, seller redirect, automatic link and Suivia refresh");
  await page.locator("#forget-local-key").click();
  await expect(page.locator("#api-key")).toHaveValue("");
  await expect(page.locator(".vehicle-card")).toHaveCount(0);
  expect(await page.evaluate(async () => Object.keys(await chrome.storage.local.get([
    "apiKey", "pendingPublication", "pendingRelier",
  ])))).toEqual([]);
  expect(errors).toEqual([]);
  console.log("PASS installed logout: vehicle and session cleanup");
} finally {
  await context.close();
}
