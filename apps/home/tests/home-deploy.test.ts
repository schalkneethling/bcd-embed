// What the introduction page needs to be deployed at https://browser-compat.dev (issue #211): the
// Wrangler configuration, the `_headers` file, and an enforcing Content-Security-Policy that the
// built page satisfies.
//
// The browser tests serve the built page on 127.0.0.1 with the exact headers of `_headers`, as
// Cloudflare would send them, and listen for `securitypolicyviolation` events in the page and in
// any worker. They run in Chromium. To run them in Chromium, Firefox and WebKit, set
// BCD_EMBED_HOME_CSP_ENGINES (see apps/home/README.md). Every request that leaves the local server
// is aborted, and the hosted API is answered from installed BCD, so no test reaches a real server.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { CompatData } from "@mdn/browser-compat-data/types";
import { chromium, firefox, webkit, type Browser, type BrowserType, type Worker } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { buildAstroSite } from "../../../tests/astro-build.js";
import {
  parseHeadersFile,
  parseJsonc,
  parsePolicy,
  type HeaderRule,
} from "../../../tests/deploy-files.js";
import { LIVE_EXAMPLE, buildFeatureResponse } from "../src/data/examples.js";
import { serve } from "./serve.js";

const homeDirectory = fileURLToPath(new URL("..", import.meta.url));
const deploymentPage = fileURLToPath(
  new URL("../../website/src/content/docs/deployment.md", import.meta.url),
);
const require = createRequire(import.meta.url);
const bcd: CompatData = require("@mdn/browser-compat-data");

const API_ORIGIN = "https://api.browser-compat.dev";

/**
 * Cloudflare Web Analytics inserts its beacon into the page at the edge, with an address of
 * `https://static.cloudflareinsights.com/beacon.min.js/` followed by a token. The owner allowed it
 * on 21 November 2026. The trailing slash makes the source a prefix. Without it, the source matches
 * only the exact path, and the tokenised address is blocked (see the path tests below).
 */
const BEACON_SOURCE = "https://static.cloudflareinsights.com/beacon.min.js/";

/** The origin of the same local address under the name `localhost`, which is a different origin. */
const localhostAlias = (origin: string): string => origin.replace("127.0.0.1", "localhost");

/** A path shaped like the one Cloudflare injects: the beacon's path, then a token of hex digits. */
const BEACON_PATH = "/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092";

/** Directives that the policy may name. Each one has a reason in the deployment page. */
const ALLOWED_DIRECTIVES = new Set([
  "default-src",
  "script-src",
  "style-src",
  "font-src",
  "img-src",
  "connect-src",
  "object-src",
  "base-uri",
  "form-action",
  "frame-ancestors",
]);

/** Sources that would let injected markup run or load, or that name more than one origin. */
const FORBIDDEN_SOURCES = [
  "'unsafe-inline'",
  "'unsafe-eval'",
  "*",
  "data:",
  "blob:",
  "http:",
  "https:",
];

let outDirectory = "";
let builtHtml = "";
let rules: HeaderRule[] = [];

/** The headers of every rule whose path matches, as Cloudflare applies them to a request. */
const headersFor = (pathname: string): Record<string, string> => {
  const found: Record<string, string> = {};
  for (const rule of rules) {
    // A path in `_headers` may end in `*`, which matches anything after the prefix.
    const matches = rule.path.endsWith("*")
      ? pathname.startsWith(rule.path.slice(0, -1))
      : rule.path === pathname;
    if (!matches) continue;
    for (const [name, value] of rule.headers) found[name] = value;
  }
  return found;
};

/** The enforcing policy that `_headers` sends with every response. */
const sentPolicy = (): string => headersFor("/")["content-security-policy"] ?? "";

/** Whether the page holds a table that asks the API for its data, which `connect-src` serves. */
const hasFetchModeTable = (html: string): boolean => /<bcd-compat-table\b[^>]*\squery="/.test(html);

/** Every font format a browser loads with `@font-face`. */
const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)$/i;

/**
 * Whether the policy's `font-src` matches the build: exactly `'self'` when it ships a font file,
 * and absent when it ships none, so `default-src 'none'` denies fonts.
 */
const fontPolicyAgrees = (policy: Map<string, string[]>, fontFiles: string[]): boolean => {
  const sources = policy.get("font-src");
  return fontFiles.length > 0
    ? sources?.length === 1 && sources[0] === "'self'"
    : sources === undefined;
};

beforeAll(async () => {
  outDirectory = await mkdtemp(join(tmpdir(), "bcd-embed-home-deploy-"));
  // The same build as `home-page.test.ts`: Vitest runs with NODE_ENV=test, which would select
  // Lit's development build, and `pnpm check` runs the tests before the packages are built. The
  // two tests build the same workspace, so the builds take turns (tests/astro-build.ts).
  await buildAstroSite(homeDirectory, outDirectory, {
    ...process.env,
    NODE_ENV: "production",
    BCD_EMBED_HOME_WORKSPACE_SOURCE: "1",
  });
  builtHtml = await readFile(join(outDirectory, "index.html"), "utf8");
  rules = parseHeadersFile(await readFile(join(outDirectory, "_headers"), "utf8"));
}, 180_000);

afterAll(async () => {
  if (outDirectory !== "") await rm(outDirectory, { recursive: true, force: true });
});

describe("the Wrangler configuration", () => {
  const read = async () =>
    parseJsonc(await readFile(join(homeDirectory, "wrangler.jsonc"), "utf8"));

  it("serves only on the apex custom domain, with no workers.dev or preview address", async () => {
    const config = await read();
    expect(config.routes).toEqual([{ pattern: "browser-compat.dev", custom_domain: true }]);
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
  });

  it("serves the files in dist with no Worker script", async () => {
    const config = await read();
    expect(config.main).toBeUndefined();
    // Exactly the directory, so no `not_found_handling`, `html_handling` or `run_worker_first` can
    // change which request gets a 404 or reaches a Worker, and none can let `/v1/` through.
    expect(config.assets).toEqual({ directory: "./dist" });
  });

  it("names no account, zone, or binding, so nothing in it identifies an account", async () => {
    const config = await read();
    expect(Object.keys(config).sort()).toEqual([
      "$schema",
      "assets",
      "compatibility_date",
      "name",
      "preview_urls",
      "routes",
      "workers_dev",
    ]);
    const text = await readFile(join(homeDirectory, "wrangler.jsonc"), "utf8");
    // An account identifier is 32 hexadecimal characters.
    expect(text).not.toMatch(/\b[0-9a-f]{32}\b/i);
  });
});

describe("the workspace's scripts", () => {
  const read = async () =>
    JSON.parse(await readFile(join(homeDirectory, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };

  it("builds the packages, then the page with its v1 check, and then deploys or dry-runs", async () => {
    const { scripts } = await read();
    expect(scripts.build).toContain("scripts/assert-no-v1.mjs dist");
    // `build` reads the element's `dist/` and does not build it, so a deploy that skipped the
    // packages could ship a stale element. Both deploy scripts build them first, with the selector
    // for this workspace's dependencies and not the workspace itself (`<package>^...` on pnpm's
    // filtering page).
    expect(scripts["build:dependencies"]).toBe('pnpm --filter "@bcd-embed/home^..." build');
    expect(scripts.deploy).toBe("pnpm run build:dependencies && pnpm run build && wrangler deploy");
    expect(scripts["deploy:dry-run"]).toBe(
      "pnpm run build:dependencies && pnpm run build && wrangler deploy --dry-run",
    );
  });
});

describe("the headers file", () => {
  it("is copied into dist, with the two plain security headers under one rule", () => {
    const everything = rules.find((rule) => rule.path === "/*");
    expect(everything?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(everything?.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("sends the policy as an enforcing header, never report-only", () => {
    const names = rules.flatMap((rule) => [...rule.headers.keys()]);
    expect(names).toContain("content-security-policy");
    expect(names).not.toContain("content-security-policy-report-only");
    // Each name appears once, so Cloudflare has nothing to join with a comma.
    expect(new Set(names).size).toBe(names.length);
  });

  it("caches the content-hashed files for a year, and leaves HTML on Cloudflare's default", () => {
    const hashed = rules.find((rule) => rule.path === "/_astro/*");
    expect(hashed?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(rules.find((rule) => rule.path === "/*")?.headers.has("cache-control")).toBe(false);
  });
});

describe("the Content-Security-Policy", () => {
  const policy = () => parsePolicy(sentPolicy());

  it("denies by default and names only the directives it explains", () => {
    expect(policy().get("default-src")).toEqual(["'none'"]);
    for (const name of policy().keys()) expect(ALLOWED_DIRECTIVES.has(name), name).toBe(true);
  });

  it("allows scripts, styles, fonts and images from the site's own files only", () => {
    // The beacon is the one source beyond the site, which the owner allowed on 21 November 2026.
    expect(policy().get("script-src")).toEqual(["'self'", BEACON_SOURCE]);
    expect(policy().get("style-src")).toEqual(["'self'"]);
    expect(policy().get("font-src")).toEqual(["'self'"]);
    expect(policy().get("img-src")).toEqual(["'self'"]);
  });

  // `font-src 'self'` is in the policy because the build ships font files. If a later design drops
  // them, the directive should go too, and a font added without it would be blocked, so the test
  // ties the two together in both directions.
  it("names font-src exactly when the build ships font files", async () => {
    const fonts = (await readdir(outDirectory, { recursive: true })).filter((name) =>
      FONT_FILE.test(name),
    );
    expect(fonts.map((name) => name.replaceAll("\\", "/")).sort()).toEqual([
      expect.stringMatching(/^_astro\/inter-tight-latin-wght-normal\.[^/]+\.woff2$/),
      expect.stringMatching(/^_astro\/jetbrains-mono-latin-400-normal\.[^/]+\.woff2$/),
    ]);
    expect(fontPolicyAgrees(policy(), fonts)).toBe(true);
  });

  it("agrees only when fonts and font-src 'self' come together, or neither does", () => {
    const withFonts = new Map([["font-src", ["'self'"]]]);
    const without = new Map<string, string[]>();
    expect(fontPolicyAgrees(withFonts, ["_astro/a.woff2"])).toBe(true);
    expect(fontPolicyAgrees(without, [])).toBe(true);
    // A directive with no font to serve, and a font the policy would block.
    expect(fontPolicyAgrees(withFonts, [])).toBe(false);
    expect(fontPolicyAgrees(without, ["_astro/a.woff2"])).toBe(false);
    // Any source beyond the site's own is more than the fonts need.
    expect(
      fontPolicyAgrees(new Map([["font-src", ["'self'", "https:"]]]), ["_astro/a.woff2"]),
    ).toBe(false);
  });

  it("names in the stylesheet only fonts that the site serves from _astro", async () => {
    const fonts = (await readdir(join(outDirectory, "_astro"))).filter((name) =>
      name.endsWith(".woff2"),
    );
    // Every font the stylesheet names is one of the site's own files.
    const css = (
      await Promise.all(
        (await readdir(join(outDirectory, "_astro")))
          .filter((name) => name.endsWith(".css"))
          .map((name) => readFile(join(outDirectory, "_astro", name), "utf8")),
      )
    ).join("\n");
    const urls = [...css.matchAll(/url\("?([^")]+)"?\)/g)].map((match) => match[1]);
    expect(urls.filter((url) => url?.endsWith(".woff2")).sort()).toEqual(
      fonts.map((name) => `/_astro/${name}`).sort(),
    );
  });

  it("closes the directives that default-src does not cover", () => {
    expect(policy().get("object-src")).toEqual(["'none'"]);
    expect(policy().get("base-uri")).toEqual(["'none'"]);
    expect(policy().get("form-action")).toEqual(["'none'"]);
    expect(policy().get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("allows no inline or eval source, wildcard, or scheme in any directive", () => {
    for (const [name, sources] of policy()) {
      for (const source of sources)
        expect(FORBIDDEN_SOURCES, `${name} ${source}`).not.toContain(source);
    }
  });

  // The tests below tie the API origin in `connect-src` to the page: it is allowed exactly when the
  // built page has a table that fetches. `'self'` stays for the beacon's reports to `/cdn-cgi/rum`.
  it("allows the API origin in connect-src when the built page has a fetch-mode table", () => {
    expect(hasFetchModeTable(builtHtml)).toBe(true);
    expect(policy().get("connect-src")).toEqual(["'self'", API_ORIGIN]);
  });

  it("recognises a fetch-mode table by its query attribute, and a source-mode table by its source", () => {
    expect(hasFetchModeTable('<bcd-compat-table query="css.properties.display">')).toBe(true);
    expect(hasFetchModeTable('<bcd-compat-table source="data-block">')).toBe(false);
    expect(hasFetchModeTable("<p>No table.</p>")).toBe(false);
  });

  it("is written out, with its reasons, on the deployment page", async () => {
    expect(await readFile(deploymentPage, "utf8")).toContain(sentPolicy());
  });
});

/** The `content` of the `<meta>` whose `property` or `name` is this key, or undefined. */
const metaContent = (html: string, key: string): string | undefined => {
  const tag = html.match(new RegExp(`<meta\\b[^>]*\\b(?:property|name)="${key}"[^>]*>`))?.[0];
  return tag?.match(/\bcontent="([^"]*)"/)?.[1];
};

/** The width and height in a PNG file's header, which the IHDR chunk holds at bytes 16 to 23. */
const pngSize = (file: Buffer): { width: number; height: number } => {
  expect(file.subarray(1, 4).toString("latin1")).toBe("PNG");
  return { width: file.readUInt32BE(16), height: file.readUInt32BE(20) };
};

describe("the link preview", () => {
  it("names the four properties Open Graph requires, with absolute URLs on the site", () => {
    expect(metaContent(builtHtml, "og:type")).toBe("website");
    expect(metaContent(builtHtml, "og:url")).toBe("https://browser-compat.dev/");
    expect(metaContent(builtHtml, "og:title")).toBe(
      builtHtml.match(/<title>([^<]*)<\/title>/)?.[1],
    );
    expect(metaContent(builtHtml, "og:image")).toBe("https://browser-compat.dev/og-image.png");
  });

  it("describes the image with its type, its real size, and alt text", async () => {
    const image = await readFile(join(outDirectory, "og-image.png"));
    const { width, height } = pngSize(image);
    expect(metaContent(builtHtml, "og:image:type")).toBe("image/png");
    expect(metaContent(builtHtml, "og:image:width")).toBe(String(width));
    expect(metaContent(builtHtml, "og:image:height")).toBe(String(height));
    // X accepts images under 5 MB and alt text of at most 420 characters.
    expect(image.byteLength).toBeLessThan(5 * 1024 * 1024);
    const alt = metaContent(builtHtml, "og:image:alt") ?? "";
    expect(alt.length).toBeGreaterThan(0);
    expect(alt.length).toBeLessThanOrEqual(420);
  });

  it("repeats the page description, and asks X for the large image card", () => {
    expect(metaContent(builtHtml, "og:description")).toBe(metaContent(builtHtml, "description"));
    expect(metaContent(builtHtml, "twitter:card")).toBe("summary_large_image");
  });
});

describe("robots.txt", () => {
  it("allows every crawler, and names a sitemap only if the build writes one", async () => {
    const robots = await readFile(join(outDirectory, "robots.txt"), "utf8");
    expect(robots).toMatch(/^User-agent: \*$/m);
    expect(robots).toMatch(/^Allow: \/$/m);
    for (const line of robots.split("\n").filter((entry) => entry.startsWith("Sitemap:"))) {
      const path = new URL(line.slice("Sitemap:".length).trim()).pathname;
      await expect(readFile(join(outDirectory, path), "utf8")).resolves.toBeDefined();
    }
  });
});

const ENGINES: Record<string, BrowserType> = { chromium, firefox, webkit };

/** The engines to run the browser tests in: Chromium, unless BCD_EMBED_HOME_CSP_ENGINES says more. */
const engineNames = (process.env.BCD_EMBED_HOME_CSP_ENGINES ?? "chromium")
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name !== "");
for (const name of engineNames) {
  if (ENGINES[name] === undefined)
    throw new Error(`Unknown engine in BCD_EMBED_HOME_CSP_ENGINES: ${name}`);
}

type Visit = {
  /** Every `securitypolicyviolation` the page or a worker reported, as "directive blocked-URI". */
  readonly violations: string[];
  /** Console messages that name the policy. */
  readonly policyMessages: string[];
  /** Workers the page started. */
  readonly workers: number;
  /** Every request to the hosted API that reached the test's route. */
  readonly apiRequests: string[];
  /** Every request to a host other than the local server (the API aside), which was aborted. */
  readonly foreignRequests: string[];
  /** Tables that rendered a `<table>`: the four built in, and the live one. */
  readonly builtInTables: number;
  readonly liveTables: number;
  /** What the extra markup that a control injects did. */
  readonly injectedScriptRan: boolean;
  /** The families of the font faces the page loaded, so a count of zero violations means fonts ran. */
  readonly loadedFonts: string[];
};

type VisitOptions = {
  /** The policy to send instead of the one in `_headers`, or a function of the server's origin. */
  readonly policy?: string | ((origin: string) => string);
  /** Scripts to answer at paths that name no file. */
  readonly scripts?: Readonly<Record<string, string>>;
  /** Markup added to the end of `<body>`, to play a page that carries inline script or style. */
  readonly injectBody?: string | ((origin: string) => string);
  /** What to wait for before reading the result. The default waits for every table to render. */
  readonly waitFor?: (violations: string[]) => boolean;
};

describe.each(engineNames)("the built page under the policy in %s", (engineName) => {
  let browser: Browser | undefined;
  const servers: Server[] = [];

  beforeAll(async () => {
    browser = await ENGINES[engineName]?.launch();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  const visit = async (options: VisitOptions = {}): Promise<Visit> => {
    if (browser === undefined) throw new Error("The browser did not launch.");
    // The server's address is known only once it listens, and a policy that names the local origin
    // is built from it. The headers function runs per request, after `origin` is set.
    let origin = "";
    const { server, url } = await serve(outDirectory, {
      scripts: options.scripts,
      headers: (pathname) => ({
        ...headersFor(pathname),
        ...(options.policy === undefined
          ? {}
          : {
              "content-security-policy":
                typeof options.policy === "function" ? options.policy(origin) : options.policy,
            }),
      }),
      transform: (pathname, body) =>
        options.injectBody !== undefined && pathname === "/"
          ? body
              .toString("utf8")
              .replace(
                "</body>",
                `${typeof options.injectBody === "function" ? options.injectBody(origin) : options.injectBody}</body>`,
              )
          : body,
    });
    servers.push(server);
    origin = new URL(url).origin;
    const context = await browser.newContext();
    try {
      const apiRequests: string[] = [];
      const foreignRequests: string[] = [];
      const local = new URL(url).origin;
      // The same local server answers under the name `localhost` too, which the beacon tests use as
      // a second origin (`'self'` does not match it). Both names reach only this machine.
      const alias = localhostAlias(local);
      // A policy check happens before a request leaves the page, so a missing `connect-src` entry
      // is reported even though this route would have answered.
      await context.route("**/*", async (route) => {
        const requested = route.request().url();
        if (requested.startsWith(`${API_ORIGIN}/`)) {
          apiRequests.push(requested);
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "access-control-allow-origin": "*" },
            body: JSON.stringify(buildFeatureResponse(bcd, LIVE_EXAMPLE.key)),
          });
        } else if ([local, alias].includes(new URL(requested).origin)) {
          await route.continue();
        } else {
          foreignRequests.push(requested);
          await route.abort();
        }
      });
      const page = await context.newPage();
      await page.addInitScript(() => {
        const violations: string[] = [];
        Object.assign(window, { cspViolations: violations });
        document.addEventListener("securitypolicyviolation", (event) => {
          violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
        });
      });
      const policyMessages: string[] = [];
      page.on("console", (message) => {
        if (/content.security.policy|refused to|violat/i.test(message.text())) {
          policyMessages.push(message.text());
        }
      });
      // A violation in a worker fires on the worker's global scope, not on the document. The page
      // starts none today, and this keeps a worker added later from reporting unheard.
      const workers: Worker[] = [];
      page.on("worker", (worker) => {
        workers.push(worker);
        void worker
          .evaluate(() => {
            const violations: string[] = [];
            Object.assign(self, { cspViolations: violations });
            self.addEventListener("securitypolicyviolation", (event) => {
              violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
            });
          })
          .catch(() => {});
      });

      await page.goto(url);
      const read = () => page.evaluate(() => Reflect.get(window, "cspViolations") as string[]);
      // The live table is lazy, and it starts below the first screen, so every visit scrolls to it
      // and it asks for its data. The control without `connect-src` needs that request to fail.
      await page.locator(".live bcd-compat-table").scrollIntoViewIfNeeded();
      if (options.waitFor === undefined) {
        await page.locator(".live bcd-compat-table[loaded] table").waitFor({ state: "attached" });
        await page.waitForFunction(
          () => document.querySelectorAll(".example-panel bcd-compat-table[loaded]").length === 4,
        );
        // A browser makes some requests after the page renders, such as Firefox's request for the
        // favicon, and reports a violation when each one is blocked. A pause lets those arrive, so
        // a count of zero is not a count taken too early.
        await page.waitForTimeout(500);
        // Use the page as a reader does: choose each example, and open a history disclosure in it.
        // Showing a panel and opening a `<details>` could set a style that the policy blocks.
        for (const label of await page.locator(".example-choices label").all()) {
          await label.click();
          await page
            .locator(".example-panel:visible bcd-compat-table details summary")
            .first()
            .click();
        }
        await page.waitForTimeout(250);
      } else {
        const wanted = options.waitFor;
        // Poll the page's own record, with a bound so a control that never fires fails clearly.
        for (let attempt = 0; attempt < 100 && !wanted(await read()); attempt += 1) {
          await page.waitForTimeout(100);
        }
      }

      const workerViolations = await Promise.all(
        workers.map((worker) =>
          worker.evaluate(() => (Reflect.get(self, "cspViolations") as string[] | undefined) ?? []),
        ),
      );
      const visited: Visit = {
        violations: [...(await read()), ...workerViolations.flat()],
        policyMessages,
        workers: workers.length,
        apiRequests,
        foreignRequests,
        builtInTables: await page.locator(".example-panel bcd-compat-table table").count(),
        liveTables: await page.locator(".live bcd-compat-table table").count(),
        injectedScriptRan: await page.evaluate(
          () => Reflect.get(window, "injectedScriptRan") === true,
        ),
        loadedFonts: await page.evaluate(async () => {
          await document.fonts.ready;
          return [...document.fonts]
            .filter((face) => face.status === "loaded")
            .map((face) => face.family.replaceAll('"', ""))
            .sort();
        }),
      };
      if (process.env.BCD_EMBED_HOME_CSP_REPORT === "1") {
        const label = options.policy === undefined ? "policy" : "control";
        console.log(
          `${engineName} ${label} ${options.injectBody === undefined ? "" : "injected "}violations=${visited.violations.length}`,
          JSON.stringify(visited),
        );
      }
      return visited;
    } finally {
      await context.close();
    }
  };

  it("reports no violation, renders the four built-in tables and the live one, and leaves localhost only for the API", async () => {
    const visited = await visit();
    expect(visited.violations).toEqual([]);
    expect(visited.policyMessages).toEqual([]);
    expect(visited.builtInTables).toBe(4);
    expect(visited.liveTables).toBe(1);
    // The live table asked for exactly its feature, and the test's route answered it.
    expect(visited.apiRequests).toEqual([
      `${API_ORIGIN}/v1/current/features/${LIVE_EXAMPLE.key}.json`,
    ]);
    expect(visited.foreignRequests).toEqual([]);
    // Both typefaces loaded under the policy, so `font-src 'self'` was exercised, not skipped.
    expect(visited.loadedFonts).toEqual(["Inter Tight", "JetBrains Mono"]);
  }, 60_000);

  // The controls show that the test above can fail. Without them, a counter that never fired
  // would also report zero.
  it("control: a policy of default-src 'none' alone blocks the page's scripts and styles", async () => {
    const visited = await visit({
      policy: "default-src 'none'",
      waitFor: (violations) => violations.length > 0,
    });
    expect(visited.violations.length).toBeGreaterThan(0);
    expect(visited.violations.some((entry) => entry.startsWith("script-src"))).toBe(true);
    expect(visited.liveTables).toBe(0);
  }, 60_000);

  it("control: without connect-src, the live table's request is blocked and the table is empty", async () => {
    const policy = sentPolicy().replace(/;\s*connect-src[^;]*/, "");
    expect(policy).not.toContain("connect-src");
    const visited = await visit({
      policy,
      waitFor: (violations) => violations.some((entry) => entry.startsWith("connect-src")),
    });
    expect(visited.violations.some((entry) => entry.startsWith("connect-src"))).toBe(true);
    expect(visited.apiRequests).toEqual([]);
    expect(visited.liveTables).toBe(0);
  }, 60_000);

  // The page names one icon, `/favicon.svg`, which the browser requests. Chromium and Firefox check
  // that request against `img-src`, and WebKit does not (measured on 21 November 2026), so this
  // control shows why `img-src 'self'` is in the policy.
  const CHECKS_ICON_AGAINST_IMG_SRC: Record<string, boolean> = {
    chromium: true,
    firefox: true,
    webkit: false,
  };
  it("control: without img-src, the engines that check the page's icon report it", async () => {
    const policy = sentPolicy().replace(/;\s*img-src[^;]*/, "");
    expect(policy).not.toContain("img-src");
    const visited = await visit({ policy });
    expect(visited.violations.map((entry) => entry.replace(/:\d+/, ""))).toEqual(
      CHECKS_ICON_AGAINST_IMG_SRC[engineName] ? ["img-src http://127.0.0.1/favicon.svg"] : [],
    );
  }, 60_000);

  // `default-src 'none'` covers fonts, so without `font-src` every engine blocks both typefaces
  // and the page falls back to the system fonts. This control shows why the directive is there.
  it("control: without font-src, both typefaces are blocked", async () => {
    const policy = sentPolicy().replace(/;\s*font-src[^;]*/, "");
    expect(policy).not.toContain("font-src");
    const visited = await visit({ policy });
    const blocked = visited.violations.map((entry) => entry.replace(/:\d+/, ""));
    expect(blocked.length).toBeGreaterThan(0);
    for (const entry of blocked) {
      expect(entry).toMatch(/^font-src http:\/\/127\.0\.0\.1\/_astro\/[^/]+\.woff2$/);
    }
    expect(visited.loadedFonts).toEqual([]);
  }, 60_000);

  // Cloudflare inserts the beacon at the edge, so no local build holds it. A stand-in module script
  // at a path shaped like the injected one stands for it. It is served under the name `localhost`,
  // a second origin that `'self'` does not match (a stand-in on the page's own origin would run
  // because of `'self'`, whatever the beacon's source said). The policy is the shipped one with the
  // beacon's origin rewritten to that second origin. The first test shows that the trailing slash
  // lets a tokenised path run. The second removes the slash, which makes the source an exact path,
  // and shows the same script blocked. Nobody should tidy the slash away.
  const standIn = { [BEACON_PATH]: "window.injectedScriptRan = true;" };
  const withBeacon = (origin: string) =>
    `<script type="module" src="${localhostAlias(origin)}${BEACON_PATH}"></script>`;
  const beaconPolicy = (slash: boolean) => (origin: string) =>
    sentPolicy().replace(
      BEACON_SOURCE,
      `${localhostAlias(origin)}${new URL(BEACON_SOURCE).pathname.slice(0, slash ? undefined : -1)}`,
    );

  it("the beacon's tokenised path runs under the shipped source rule, with its trailing slash", async () => {
    expect(beaconPolicy(true)("http://127.0.0.1:1")).toContain(
      " http://localhost:1/beacon.min.js/;",
    );
    const visited = await visit({
      policy: beaconPolicy(true),
      scripts: standIn,
      injectBody: withBeacon,
    });
    expect(visited.violations).toEqual([]);
    expect(visited.injectedScriptRan).toBe(true);
    // The rest of the page still rendered, so the rewritten policy kept `'self'`.
    expect(visited.liveTables).toBe(1);
  }, 60_000);

  it("the beacon's tokenised path is blocked when the source loses its trailing slash", async () => {
    expect(beaconPolicy(false)("http://127.0.0.1:1")).toContain(
      " http://localhost:1/beacon.min.js;",
    );
    const visited = await visit({
      policy: beaconPolicy(false),
      scripts: standIn,
      injectBody: withBeacon,
    });
    expect(visited.violations.map((entry) => entry.replace(/:\d+/, ""))).toEqual([
      `script-src-elem http://localhost${BEACON_PATH}`,
    ]);
    expect(visited.injectedScriptRan).toBe(false);
  }, 60_000);

  it("control: the policy blocks an inline script and a style attribute that markup adds", async () => {
    const visited = await visit({
      injectBody:
        '<script>window.injectedScriptRan = true</script><p style="color: red">Injected</p>',
      waitFor: (violations) =>
        violations.some((entry) => entry.startsWith("script-src")) &&
        violations.some((entry) => entry.startsWith("style-src")),
    });
    expect(visited.violations.some((entry) => entry.startsWith("script-src"))).toBe(true);
    expect(visited.violations.some((entry) => entry.startsWith("style-src"))).toBe(true);
    expect(visited.injectedScriptRan).toBe(false);
  }, 60_000);
});
