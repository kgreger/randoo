import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8"));

export default defineConfig(({ command }) => ({
  // Served under demo.konstantingreger.net/randoo/ in production (see
  // demo-vps-infra's nginx config), so every asset URL the production
  // build emits needs this prefix baked in. `base` affects Vite's own
  // dev server too, not just `vite build` - conditioning it on `command`
  // keeps `npm run dev` at "/" (localhost:5173), the README's documented
  // workflow, unchanged.
  base: command === "build" ? "/randoo/" : "/",
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // MapLibre's worker comes as an .mjs file and is loaded as a module
        // worker, which browsers refuse unless it is served as JavaScript.
        // Not every server maps .mjs to that, every one maps .js.
        assetFileNames: (asset) =>
          asset.name?.endsWith(".mjs") ? "assets/[name]-[hash].js" : "assets/[name]-[hash][extname]",
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
}));
