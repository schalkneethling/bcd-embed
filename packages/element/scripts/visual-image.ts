// The Playwright container image that records and compares the visual snapshots. The tag is the
// installed `@playwright/test` version, because the image carries the browser builds that exactly
// that version drives. `tests/visual-image.test.ts` fails when this tag, the installed version,
// or the image in `.github/workflows/element-browser.yml` differ, so a Playwright update changes
// all of them in one commit.
export const PLAYWRIGHT_IMAGE = "mcr.microsoft.com/playwright:v1.65.2-noble";

// The image is published for amd64 and arm64, and the two render differently. CI runs amd64, so
// the local container runs amd64 too, under emulation on an arm64 machine.
export const PLAYWRIGHT_IMAGE_PLATFORM = "linux/amd64";
