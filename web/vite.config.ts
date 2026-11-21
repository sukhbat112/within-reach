import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// base "./" keeps the build portable (GitHub Pages sub-path, any static host)
export default defineConfig({
  base: "./",
  plugins: [react()],
  worker: { format: "es" },
  // MapLibre alone is ~1 MB minified; splitting it buys nothing for a single-page map app
  build: { chunkSizeWarningLimit: 1600 },
});
