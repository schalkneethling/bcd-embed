import { createRequire } from "node:module";

import { describe, expect, it } from "vite-plus/test";

import config from "../playwright.nvda.config.ts";

// The NVDA configuration retries a test only when the error says that NVDA did not start. If a
// Guidepup update rewords that error, the rule stops matching and the retry is lost without a
// warning, so these tests read the text from the installed package.
const require = createRequire(import.meta.url);
const guidepupErrors: Record<string, string> = require("@guidepup/guidepup/lib/windows/errors.js");

const retriesFor = (message: string): number => {
  if (!Array.isArray(config.retries)) {
    throw new TypeError("The NVDA configuration has no list of retry rules");
  }
  // As Playwright does: the largest count among the rules that match.
  const counts = config.retries
    .filter(({ condition }) => condition === undefined || message.match(condition))
    .map(({ count }) => count);
  return Math.max(0, ...counts);
};

describe("the NVDA retry rule", () => {
  it("retries once when Guidepup cannot start NVDA", () => {
    const text = guidepupErrors["ERR_NVDA_CANNOT_BE_STARTED"];

    expect(text).toBeTypeOf("string");
    expect(retriesFor(`Error: ${text}`)).toBe(1);
  });

  it("retries once when starting NVDA takes the whole time limit", () => {
    expect(retriesFor('Test timeout of 600000ms exceeded while setting up "nvda".')).toBe(1);
  });

  it("does not retry a missing NVDA, a wrong announcement or a slow test", () => {
    expect(retriesFor(`Error: ${guidepupErrors["ERR_NVDA_NOT_INSTALLED"]}`)).toBe(0);
    expect(retriesFor("Error: expect(received).toContain(expected)")).toBe(0);
    expect(retriesFor("Test timeout of 600000ms exceeded.")).toBe(0);
  });
});
