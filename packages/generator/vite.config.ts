import { defineConfig } from "vite-plus";

export default defineConfig({
  build: {
    lib: {
      entry: { index: "src/index.ts", bin: "src/bin.ts", "diff-bin": "src/diff-bin.ts" },
      fileName: (_format, entryName) => `${entryName}.js`,
      formats: ["es"],
    },
    rolldownOptions: {
      external: [
        "@bcd-embed/core",
        "@bcd-embed/schema",
        "@mdn/browser-compat-data",
        "ajv",
        "ajv-formats",
        "node:crypto",
        "node:fs/promises",
        "node:module",
        "node:path",
        "node:zlib",
      ],
    },
  },
});
