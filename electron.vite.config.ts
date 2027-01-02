// @ts-expect-error Pinned upstream build plugin is JavaScript.
import { traditionalLocalePlugin } from "./vendor/folia/dev/i18n/traditionalLocalePlugin.mjs";
// @ts-expect-error Pinned upstream build plugin is JavaScript.
import { icuFoliaDataPlugin } from "./vendor/folia/dev/icuFolia/icuFoliaDataPlugin.mjs";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/main/index.ts"),
          worker: resolve("src/main/worker.ts"),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/preload/index.ts"),
          musicMini: resolve("src/preload/musicMini.ts"),
        },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: "src/renderer",
    server: { warmup: { clientFiles: ["./src/music/mini.tsx"] } },
    resolve: {
      // Folia source files use @/ paths relative to vendor/folia/src.
      alias: { "@": resolve("vendor/folia/src") },
    },
    plugins: [
      traditionalLocalePlugin(),
      icuFoliaDataPlugin(),
      tailwindcss(),
      react(),
      {
        name: "development-csp",
        apply: "serve",
        transformIndexHtml(html) {
          return html
            .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
            .replace("connect-src 'self'", "connect-src 'self' ws:");
        },
      },
    ],
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve("src/renderer/index.html"),
          musicMini: resolve("src/renderer/music-mini.html"),
        },
        output: {
          codeSplitting: {
            groups: [
              {
                name: "react-vendor",
                priority: 40,
                test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              },
              {
                name: "state-vendor",
                priority: 35,
                test: /[\\/]node_modules[\\/](@tanstack|zustand)[\\/]/,
              },
              {
                name: "motion-vendor",
                priority: 30,
                test: /[\\/]node_modules[\\/](framer-motion|motion-dom|motion-utils|animejs)[\\/]/,
              },
            ],
          },
        },
      },
    },
  },
});
