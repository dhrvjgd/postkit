import { createRequire } from "node:module";
import path from "node:path";

import { svelte, vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "electron-vite";

// Bun's isolated linker makes Electron visible to this workspace but not to electron-vite.
const fromDesktop = createRequire(import.meta.url);
process.env.ELECTRON_MAJOR_VER ??= fromDesktop("electron/package.json").version.split(".")[0];
process.env.ELECTRON_EXEC_PATH ??= fromDesktop("electron");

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
          "workflow-worker": path.resolve(import.meta.dirname, "src/main/workflow-worker.ts"),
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
