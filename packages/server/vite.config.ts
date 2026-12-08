import { defineConfig } from "vite-plus";

export default defineConfig({
  build: {
    lib: { entry: "src/index.ts", fileName: () => "index.js", formats: ["es"] },
    rolldownOptions: { external: ["@bcd-embed/schema"] },
  },
});
