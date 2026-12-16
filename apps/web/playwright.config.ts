import { defineConfig, devices } from "@playwright/test";

const useBuiltSite = process.env.SUIVIA_E2E_BUILT === "1";
const baseURL = useBuiltSite ? "http://127.0.0.1:3108" : "http://localhost:3000";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: "html",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: useBuiltSite
      ? "pnpm exec next start --hostname 127.0.0.1 --port 3108"
      : process.env.CI ? "pnpm exec next dev --port 3000" : "pnpm dev",
    url: baseURL,
    reuseExistingServer: !useBuiltSite && !process.env.CI,
    timeout: 120000,
  },
});
