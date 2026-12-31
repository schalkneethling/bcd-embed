import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testMatch: "startup.nvda.ts",
  workers: 1,
  timeout: 3 * 60 * 1000,
  retries: [
    {
      count: 1,
      condition: /NVDA cannot be started|while setting up "nvda"/,
    },
  ],
  reporter: [["list"], ["json", { outputFile: "results.json" }]],
  projects: [{ name: "firefox", use: { ...devices["Desktop Firefox"], headless: false } }],
});
