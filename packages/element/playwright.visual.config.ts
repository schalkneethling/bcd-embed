// Visual snapshots of the table's responsive layout (issue #201), in Chromium, Firefox, and WebKit.
// They reuse the browser test setup (playwright.e2e.config.ts) but match `*.visual.ts`, so the
// Element browser workflow's browser job does not run them.
//
// A snapshot depends on the operating system, its fonts, and the browser build, so the tests run
// only in the official Playwright container, `mcr.microsoft.com/playwright:v<version>-noble`
// (scripts/visual-image.ts), on a developer's machine and in CI alike. `pnpm --filter
// @schalkneethling/bcd-embed test:visual` starts it, and the `visual` job in
// `.github/workflows/element-browser.yml` uses the same image. Record or update the baselines the
// same way, with `test:visual --update-snapshots`, and never commit a baseline made on the host.
//
// The image sets PLAYWRIGHT_BROWSERS_PATH to /ms-playwright, which the check below uses to refuse
// a run anywhere else. The container is Linux, so the baselines live in one folder per project,
// without the platform segment that the default template adds.
import { defineConfig } from "@playwright/test";

import browserTests from "./playwright.e2e.config.js";

if (process.env.PLAYWRIGHT_BROWSERS_PATH !== "/ms-playwright") {
  throw new Error(
    "The visual tests run only inside the Playwright container, because a baseline made on the " +
      "host fails in CI. Run `pnpm --filter @schalkneethling/bcd-embed test:visual`.",
  );
}

export default defineConfig({
  ...browserTests,
  testMatch: "**/*.visual.ts",
  snapshotPathTemplate: "{testDir}/__snapshots__/{testFileName}/{projectName}/{arg}{ext}",
});
