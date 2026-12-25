import { defineConfig } from "vite";

// base "./" lets the built site work from any folder, including GitHub Pages.
export default defineConfig({
  base: "./",
  build: { target: "es2022" },
  server: { proxy: { "/api": "http://localhost:8080" } },
  test: { globals: true, testTimeout: 60000 },
});
