import { resolve } from "node:path";

const source = import.meta.dir;
const output = resolve(source, "dist");
const unpacked = resolve(output, "unpacked");
const installer = resolve(output, "PostKit.ccx");
const manifest = (await Bun.file(resolve(source, "manifest.json")).json()) as {
  version?: unknown;
};
const tag = process.env.PREMIERE_RELEASE_TAG;

if (
  typeof manifest.version !== "string" ||
  !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(manifest.version)
) {
  throw new Error("Expected a stable X.Y.Z version in plugins/premiere/manifest.json");
}
if (tag !== undefined && tag !== `premiere-v${manifest.version}`) {
  throw new Error(
    `Expected tag premiere-v${manifest.version} to match the plugin manifest, got ${tag}`,
  );
}

// UXP loads premierepro and uxp from the host; everything else is bundled into one panel.js.
const bundled = await Bun.build({
  entrypoints: [resolve(source, "src/panel.ts")],
  outdir: unpacked,
  target: "browser",
  format: "iife",
  external: ["premierepro", "uxp"],
  minify: true,
});
if (!bundled.success) {
  for (const log of bundled.logs) console.error(log);
  throw new Error("Failed to bundle the Premiere panel.");
}
if (!bundled.outputs.some((file) => file.path.endsWith("panel.js"))) {
  throw new Error("Expected the panel bundle to produce panel.js.");
}

await Bun.write(resolve(unpacked, "manifest.json"), Bun.file(resolve(source, "manifest.json")));
await Bun.write(resolve(unpacked, "index.html"), Bun.file(resolve(source, "index.html")));

// Creative Cloud installs a ZIP with a single-host manifest at the root.
const runtime = ["manifest.json", "index.html", "panel.js"];
const files = Object.fromEntries(runtime.map((name) => [name, Bun.file(resolve(unpacked, name))]));
const ccx = await new Bun.Archive(files, { format: "zip" }).bytes();
await Bun.write(installer, ccx);
await Bun.write(resolve(output, "SHA256SUMS.txt"), `${Bun.SHA256.hash(ccx, "hex")}  PostKit.ccx\n`);
console.log(`Built PostKit for Premiere Pro v${manifest.version} at ${installer}`);
