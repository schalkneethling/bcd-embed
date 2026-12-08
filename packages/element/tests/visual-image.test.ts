import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";
import { describe, expect, it } from "vite-plus/test";

import { PLAYWRIGHT_IMAGE } from "../scripts/visual-image.ts";

// The visual snapshots are valid only in the Playwright image whose tag is the installed version
// (scripts/visual-image.ts). These tests fail when a Playwright update moves one of the places
// that name the version and leaves another behind.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const repositoryRoot = join(packageRoot, "../..");

const readJson = async (path: string): Promise<Record<string, any>> =>
  JSON.parse(await readFile(path, "utf8"));

const installedVersion = async (): Promise<string> => {
  const require = createRequire(join(packageRoot, "package.json"));
  const manifest = await readJson(require.resolve("@playwright/test/package.json"));
  return manifest.version;
};

describe("the Playwright container image for the visual tests", () => {
  it("is tagged with the installed @playwright/test version", async () => {
    expect(PLAYWRIGHT_IMAGE).toBe(
      `mcr.microsoft.com/playwright:v${await installedVersion()}-noble`,
    );
  });

  it("matches the exact versions declared in package.json and the root package.json", async () => {
    const version = await installedVersion();
    const element = await readJson(join(packageRoot, "package.json"));
    const root = await readJson(join(repositoryRoot, "package.json"));

    expect(element.devDependencies["@playwright/test"]).toBe(version);
    expect(root.devDependencies.playwright).toBe(version);
  });

  it("is the container of the visual job in the Element browser workflow", async () => {
    const workflow = parse(
      await readFile(join(repositoryRoot, ".github/workflows/element-browser.yml"), "utf8"),
    );

    expect(workflow.jobs.visual.container.image).toBe(PLAYWRIGHT_IMAGE);
  });
});
