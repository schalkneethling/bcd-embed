// Makes NVDA fail on the first attempt only, in ways that do not touch Guidepup's own code, and
// records whether Playwright's retry rule matches the failure.
import { execFile } from "node:child_process";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";

import { nvdaTest } from "@guidepup/playwright";
import { expect } from "@playwright/test";

type Undo = () => Promise<void> | void;

const require = createRequire(import.meta.url);

const nvdaPath = (): string => {
  const library = dirname(require.resolve("@guidepup/guidepup"));
  const { getGuidepupNVDAInstallationPath } = require(
    join(library, "windows", "NVDA", "getGuidepupNVDAInstallationPath.js"),
  ) as { getGuidepupNVDAInstallationPath: () => string | null };
  const path = getGuidepupNVDAInstallationPath();
  if (!path) throw new Error("No Guidepup copy of NVDA on this machine");
  return path;
};

const sabotages: Record<string, () => Promise<Undo> | Undo> = {
  /** nvda.exe is not a program Windows can run. */
  broken: () => {
    const path = nvdaPath();
    const backup = `${path}.backup`;
    renameSync(path, backup);
    writeFileSync(path, "not a program");
    return () => {
      if (!existsSync(backup)) return;
      rmSync(path);
      renameSync(backup, path);
    };
  },
  /** NVDA starts and is ended before it is ready. */
  killed: () => {
    const timer = setInterval(() => execFile("taskkill", ["/F", "/IM", "nvda.exe"], () => {}), 200);
    return () => clearInterval(timer);
  },
  /** Another program listens on the port that NVDA and Guidepup use, and never answers. */
  port: async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(6837, "127.0.0.1", resolve));
    return () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    };
  },
};

const scenario = process.env["SCENARIO"] ?? "";

const test = nvdaTest.extend<{ sabotage: void }>({
  // Automatic fixtures are set up before the fixtures a test asks for, so this runs before NVDA.
  sabotage: [
    async ({}, use, testInfo) => {
      const undo = testInfo.retry === 0 ? await sabotages[scenario]?.() : undefined;
      await use();
      await undo?.();
    },
    { auto: true },
  ],
});

test(`scenario: ${scenario}`, async ({ page, nvda }) => {
  await page.setContent("<title>Startup</title><main><button>Save</button></main>");
  await nvda.navigateToWebContent();
  await nvda.press("Tab");
  const spoken = (await nvda.spokenPhraseLog()).join(" | ");
  console.log("NVDA said:", spoken);
  expect(spoken).toContain(scenario === "wrong-announcement" ? "Delete" : "Save");
});
