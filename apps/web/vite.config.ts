import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * 开发代理要打到哪台 API。
 *
 * 这里的默认值必须和 `apps/api/src/main.ts` 的 `DEFAULT_PORT` **是同一个数**。
 * 两个默认值各写一份、各自漂移过一次：代理指 3000、API 起在 8080，于是
 * `pnpm dev` 打开页面每个请求都是 502，而后端日志干净得像没事发生——
 * 因为请求根本没到它。
 *
 * 想换端口时改一处就够：`ROTARYPHONE_API_PORT` 是后端自己认的变量名，
 * 这里读同一个，省掉「两边都要改、只改了一边」这个坑。
 */
const apiPort = process.env.ROTARYPHONE_API_PORT?.trim() || process.env.PORT?.trim() || "8080";
const apiTarget = process.env.ROTARYPHONE_API_TARGET?.trim() || `http://127.0.0.1:${apiPort}`;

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
      "/api": { target: apiTarget, changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
