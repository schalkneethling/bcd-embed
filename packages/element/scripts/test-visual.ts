// Runs the visual snapshot tests (`e2e/layout.visual.ts`) inside the official Playwright container.
// `pnpm --filter @schalkneethling/bcd-embed test:visual` is the one command for it, and every
// argument after it goes to `playwright test`, so `--update-snapshots` records the baselines.
//
// A snapshot depends on the operating system, its fonts, and the browser build, so a baseline made
// on the host fails in CI. The container is the same image the Element browser workflow uses
// (scripts/visual-image.ts). The repository is mounted at /work, so the baselines are written to
// the working tree, but the dependencies are not: `node_modules` directories hold macOS binaries
// on the host, so named Docker volumes cover the three that `pnpm install` fills in the container
// and the Linux install never touches the host's.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PLAYWRIGHT_IMAGE, PLAYWRIGHT_IMAGE_PLATFORM } from "./visual-image.ts";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rootManifest = JSON.parse(readFileSync(`${repositoryRoot}/package.json`, "utf8")) as {
  packageManager: string;
};

// "pnpm@11.24.0" -> "11.24.0". The image has Node and npm but no Corepack, so npm installs pnpm.
const pnpmVersion = rootManifest.packageManager.replace(/^pnpm@/, "");

// Runs in the container, as root, in /work. The arguments for Playwright arrive as "$@".
const containerScript = `
set -euo pipefail
# Root owns what the container wrote: the snapshots, the test results, and the two builds that
# Playwright's global setup makes (e2e/global-setup.ts). The trap hands them back to the host user
# on every exit, including a failed install or a Playwright run that stops after a partial build,
# because a root-owned dist/ would block the next host build.
give_back() {
  chown -R "$HOST_UID:$HOST_GID" \
    packages/element/e2e/__snapshots__ \
    packages/element/test-results \
    packages/element/dist \
    packages/element/e2e/frameworks/dist 2>/dev/null || true
}
trap give_back EXIT
npm install --global --silent pnpm@${pnpmVersion}
pnpm install --frozen-lockfile --filter @schalkneethling/bcd-embed...
pnpm --filter @schalkneethling/bcd-embed run test:visual:run "$@"
`;

const volume = (name: string, path: string): string[] => [
  "--volume",
  `bcd-embed-visual-${name}:/work/${path}`,
];

const result = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "--init",
    "--ipc=host",
    `--platform=${PLAYWRIGHT_IMAGE_PLATFORM}`,
    "--workdir",
    "/work",
    "--volume",
    `${repositoryRoot}:/work`,
    ...volume("node-modules", "node_modules"),
    ...volume("element-node-modules", "packages/element/node_modules"),
    ...volume("schema-node-modules", "packages/schema/node_modules"),
    "--volume",
    "bcd-embed-visual-pnpm-store:/pnpm-store",
    "--env",
    "npm_config_store_dir=/pnpm-store",
    "--env",
    `HOST_UID=${process.getuid?.() ?? 0}`,
    "--env",
    `HOST_GID=${process.getgid?.() ?? 0}`,
    PLAYWRIGHT_IMAGE,
    "bash",
    "-c",
    containerScript,
    "bash",
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);

if (result.error) {
  console.error(
    `Could not run Docker: ${result.error.message}. The visual tests run only inside ${PLAYWRIGHT_IMAGE}, so Docker is required.`,
  );
  process.exit(1);
}
process.exit(result.status ?? 1);
