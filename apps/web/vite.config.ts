import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [{ find: "@rotaryphone/web", replacement: r("./src/shell.tsx") }],
  },
  server: {
    port: 5173,
    proxy: {
      // The API owns /api/v1; proxying keeps the browser same-origin in dev so
      // cookies and the dev server behave like the deployed deployment.
      "/api": { target: "http://127.0.0.1:3000", changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
