import path from "node:path";

import { svelte, vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: {
    build: {
      externalizeDeps: {
        exclude: ["@postkit/media", "effect"],
      },
      rollupOptions: {
        input: {
          index: path.resolve(import.meta.dirname, "src/main/index.ts"),
          "separate-worker": path.resolve(import.meta.dirname, "src/main/separate-worker.ts"),
        },
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: {
        exclude: ["@postkit/media"],
      },
    },
  },
  renderer: {
    resolve: {
      alias: {
        "#lib": path.resolve(import.meta.dirname, "src/renderer/src/lib"),
      },
    },
    plugins: [
      tailwindcss(),
      svelte({
        configFile: false,
        preprocess: vitePreprocess(),
        compilerOptions: { runes: true },
      }),
    ],
  },
});
