import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {},
  lint: {
    // The plugin set the Calavera-managed oxlint.json enabled before Vite+ took over linting.
    plugins: ["eslint", "typescript", "unicorn", "oxc"],
    // `options.typeAware` and `options.typeCheck` stay off. `pnpm typecheck` runs `tsc` on every
    // TypeScript file, and tests/typecheck-coverage.test.ts keeps it that way. With Vite+ 1.9.0,
    // `typeCheck` uses a tsrs 7.1.0-beta build that reads one tsconfig per folder, so it reports
    // false errors in apps/worker/tests/worker.test.ts, which apps/worker/tsconfig.test.json
    // checks. `typeAware` adds 44 warnings, mostly in the unchecked `.mjs` scripts, which is a lint
    // policy change of its own.
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
  },
});
