import { test, expect } from "@playwright/test";
import { fileURLToPath } from "url";

// French labels observed in the live Marketplace composer on 2026-12-04.
// All navigation is intercepted; no vehicle or listing is sent to Facebook.
for (const scenario of ["current-french", "missing-transmission", "price-rejected"] as const) {
  test(`vehicle fields: ${scenario}`, async ({ page }) => {
    test.setTimeout(60000);
    const url = "https://www.facebook.com/marketplace/create/vehicle";
    await page.route(url, route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: '<main id="form"><div id="make"><label>Marque<input aria-label="Marque"></label></div><label>Modèle<input aria-label="Modèle"></label><label>Prix<input aria-label="Prix"></label><label>Description<textarea aria-label="Description"></textarea></label></main>',
    }));
    await page.goto(url);
    await page.evaluate(mode => {
      const form = document.getElementById("form")!;
      let nextId = 0;
      function dropdown(name: string, values: string[], onSelect?: () => void) {
        const label = document.createElement("label");
        label.setAttribute("role", "combobox");
        label.setAttribute("tabindex", "0");
        label.setAttribute("aria-expanded", "false");
        const caption = document.createElement("span");
        caption.id = `label-${nextId++}`;
        caption.textContent = name;
        label.setAttribute("aria-labelledby", caption.id);
        const selected = document.createElement("span");
        selected.textContent = "\u00a0";
        label.append(caption, selected);
        label.onclick = () => {
          const menu = document.createElement("div");
          menu.id = `menu-${caption.id}`;
          menu.setAttribute("role", "listbox");
          label.setAttribute("aria-controls", menu.id);
          label.setAttribute("aria-expanded", "true");
          const close = () => {
            menu.remove();
            label.setAttribute("aria-expanded", "false");
          };
          label.onkeydown = event => { if (event.key === "Escape") close(); };
          for (const value of values) {
            const option = document.createElement("div");
            option.setAttribute("role", "option");
            option.textContent = value;
            option.onclick = () => {
              selected.textContent = value;
              label.dataset.selected = value;
              close();
              onSelect?.();
            };
            menu.append(option);
          }
          document.body.append(menu);
        };
        form.append(label);
      }
      dropdown("Type de véhicule", ["Voiture ou camion", "Motocyclette"], () => {
        // Facebook replaces the text make and mounts the vehicle-specific
        // fields only AFTER the correct vehicle type has been selected.
        setTimeout(() => {
          document.getElementById("make")!.remove();
          dropdown("Marque", ["Chevrolet", "GMC"]);
          const mileage = document.createElement("input");
          mileage.setAttribute("aria-label", "Kilométrage");
          form.append(mileage);
          dropdown("Style de carrosserie", ["À hayon", "Décapotable", "VUS"]);
          dropdown("Couleur extérieure", ["Blanc", "Bleu"]);
          dropdown("Couleur intérieure", ["Noir", "Gris"]);
          dropdown("Type de carburant", ["Essence", "Électrique"]);
          dropdown("Boîte de vitesses", mode === "missing-transmission"
            ? ["Boîte de vitesses manuelle"]
            : ["Boîte de vitesses manuelle", "Boîte de vitesses automatique"]);
        }, 450);
      });
      dropdown("Année", ["2025", "2024"]);
      if (mode === "price-rejected") {
        const price = document.querySelector<HTMLInputElement>('input[aria-label="Prix"]')!;
        price.onchange = () => setTimeout(() => { price.value = ""; }, 10);
        dropdown("État du véhicule", ["Excellent", "Bon"]);
      }
      const state = window as unknown as { chrome: unknown; runFill: () => Promise<unknown> };
      state.chrome = {
        storage: { local: { get: (_: unknown, cb: (data: object) => void) => cb({}), set: () => {}, remove: () => {} } },
        runtime: {
          onMessage: { addListener: (listener: (msg: object, sender: object, cb: (result: unknown) => void) => void) => {
            state.runFill = () => new Promise(resolve => listener({
              type: "FILL_MARKETPLACE_FORM",
              vehicle: {
                id: "synthetic-fields", year: 2024, make: "GMC", model: "Test", trim: "SLT",
                mileage: 12345, price: 25000, description: "Description de test",
                bodyStyle: "Hatchback", interiorColor: "Jet Black", exteriorColor: "White",
                fuelType: "Gasoline", transmission: "Automatic",
              },
            }, {}, resolve));
          } },
          sendMessage: (_: unknown, cb: (data: object) => void) => cb({ success: true }),
        },
      };
    }, scenario);
    await page.addScriptTag({ path: fileURLToPath(new URL("../dist/content.js", import.meta.url)) });
    const report = await page.evaluate(() => (window as unknown as {
      runFill: () => Promise<{ filled: string[]; issues: { field: string; reason: string }[] }>;
    }).runFill());
    // This fixture deliberately has no photos; gallery coverage lives in photos.spec.ts.
    const fieldIssues = report.issues.filter(issue => issue.field !== "photos");
    for (const [name, value] of [
      ["Type de véhicule", "Voiture ou camion"], ["Année", "2024"], ["Marque", "GMC"],
      ["Style de carrosserie", "À hayon"], ["Couleur extérieure", "Blanc"],
      ["Couleur intérieure", "Noir"], ["Type de carburant", "Essence"],
    ]) {
      await expect(page.getByRole("combobox", { name, exact: true })).toHaveAttribute("data-selected", value);
    }
    await expect(page.getByLabel("Modèle", { exact: true })).toHaveValue("Test SLT");
    await expect(page.getByLabel("Kilométrage", { exact: true })).toHaveValue("12345");
    if (scenario === "price-rejected") {
      await expect(page.getByLabel("Prix", { exact: true })).toHaveValue("");
      expect(report.filled).not.toContain("prix");
      expect(fieldIssues.map((issue) => issue.field)).toEqual(["price", "condition"]);
      await expect(page.getByRole("combobox", { name: "État du véhicule" })).not.toHaveAttribute("data-selected", /.+/);
      return;
    }
    await expect(page.getByLabel("Prix", { exact: true })).toHaveValue("25000");
    await expect(page.getByLabel("Description", { exact: true })).toHaveValue("Description de test");
    if (scenario === "current-french") {
      await expect(page.getByRole("combobox", { name: "Boîte de vitesses", exact: true }))
        .toHaveAttribute("data-selected", "Boîte de vitesses automatique");
      expect(fieldIssues).toEqual([]);
    } else {
      expect(fieldIssues).toHaveLength(1);
      expect(fieldIssues[0]).toMatchObject({ field: "transmission", reason: "missing_option" });
      expect(report.filled).not.toContain("transmission");
    }
  });
}
