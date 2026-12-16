import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  // Photo and video scenarios each launch a Chromium renderer and encoder.
  workers: 2,
  forbidOnly: Boolean(process.env.CI),
  use: { headless: true },
});
