import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { svelte, vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const desktopDir = path.resolve(import.meta.dirname, "../desktop");
const devkitDir = path.join(desktopDir, ".hutch", "devkit");

if (!existsSync(path.join(devkitDir, "package.json"))) {
  execFileSync("hutch", ["electrobun", "prepare"], {
    cwd: desktopDir,
    shell: process.platform === "win32",
    stdio: "inherit",
  });
}

const { electrobunViteAliases } = (await import(
  pathToFileURL(path.join(devkitDir, "api", "config", "electrobun-vite.ts")).href
)) as {
  electrobunViteAliases: (root: string) => Array<{ find: RegExp; replacement: string }>;
};

export default defineConfig({
  server: { port: 5174, strictPort: true },
  preview: { port: 5174, strictPort: true },
  resolve: {
    alias: [
      { find: "#lib", replacement: path.resolve("./src/lib") },
      ...electrobunViteAliases(devkitDir),
    ],
  },
  build: { outDir: "../desktop/dist", emptyOutDir: true },
  plugins: [
    tailwindcss({ optimize: { minify: true } }),
    svelte({
      configFile: false,
      preprocess: vitePreprocess(),
      compilerOptions: { runes: true },
    }),
  ],
});
