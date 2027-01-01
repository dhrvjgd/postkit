import { rm, truncate, writeFile } from "node:fs/promises";

/** Make a real, directly spawnable CLI for tests, including on Windows without a shell. */
export async function testCli(path: string, source: string): Promise<string> {
  if (process.platform !== "win32") {
    await writeFile(path, `#!/usr/bin/env bun\n${source}\n`, { mode: 0o755 });
    return path;
  }
  const entry = path + ".js";
  const outfile = path + ".exe";
  await writeFile(entry, source);
  try {
    await Bun.build({ entrypoints: [entry], compile: { outfile } });
    return outfile;
  } finally {
    await rm(entry, { force: true });
  }
}

/** Model fixtures have the same on-disk size as the pinned asset without allocating a large JS buffer. */
export async function testModelFile(path: string, size: number): Promise<void> {
  await writeFile(path, "");
  await truncate(path, size);
}
