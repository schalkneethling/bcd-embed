import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vite-plus/test";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const tsc = join(root, "node_modules", ".bin", "tsc");

const lines = async (command: string, args: string[], cwd = root): Promise<string[]> =>
  (await run(command, args, { cwd })).stdout.trim().split("\n");

// The root and every workspace, as pnpm lists them. `pnpm typecheck` runs the root's `typecheck`
// script, which runs each workspace's.
const projectDirectories = async (): Promise<string[]> => {
  const { stdout } = await run("pnpm", ["ls", "--recursive", "--depth", "-1", "--json"], {
    cwd: root,
  });
  return (JSON.parse(stdout) as { path: string }[]).map(({ path }) => path);
};

// The tsconfig files one `typecheck` script hands to `tsc`. A bare `tsc` reads `tsconfig.json`.
// A form this parser does not model fails the test, so it cannot pass by checking the wrong project.
const projectsOf = (script: string): string[] =>
  script
    .split("&&")
    .map((command) => command.trim())
    .filter((command) => /^tsc\b/.test(command))
    .map((command) => {
      if (/\|\||;|\s(?:-b|--build)\b/.test(command)) {
        throw new Error(`Unsupported typecheck command: ${command}`);
      }
      return /\s(?:--project|-p)[\s=]+(\S+)/.exec(command)?.[1] ?? "tsconfig.json";
    });

describe("pnpm typecheck", () => {
  it("type-checks every tracked TypeScript file except declaration files", async () => {
    const checked = new Set<string>();
    for (const directory of await projectDirectories()) {
      const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      for (const project of projectsOf(manifest.scripts?.typecheck ?? "")) {
        const files = await lines(tsc, ["--project", project, "--listFilesOnly"], directory);
        for (const file of files) checked.add(relative(root, file));
      }
    }
    // Declaration files are left out: `skipLibCheck` in the root tsconfig skips every `.d.ts`,
    // so listing one does not mean `tsc` checked it.
    const tracked = await lines("git", [
      "ls-files",
      "--",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
      ":(exclude)*.d.ts",
    ]);
    expect(tracked.filter((file) => !checked.has(file))).toEqual([]);
  }, 60_000);
});
