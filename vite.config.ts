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
    // TypeScript file, and tests/typecheck-coverage.test.ts keeps it that way, so `typeCheck` would
    // add a second checker (a tsrs 7.1.0-beta build in Vite+ 1.9.0) without adding coverage.
    // Measured on 2026-12-10, `typeAware` adds 44 warnings and no errors, 17 of them in
    // packages/element/screen-reader/component-steps.ts. Turning it on is a lint policy change of
    // its own.
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
  },
});
